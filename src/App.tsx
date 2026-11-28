import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRightLeft,
  Bell,
  CheckCircle2,
  ClipboardList,
  Clock,
  Database,
  FileText,
  KeyRound,
  Layers,
  Lock,
  PackageCheck,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  api,
  setAuthToken,
  type AuthUser,
  type CategoryRecord,
  type DashboardSummary,
  type HealthResponse,
  type LocationRecord,
  type SearchHistoryEntry,
  type SearchSuggestionItem,
} from './lib/api.ts';

type TabId = 'overview' | 'operations' | 'schema' | 'workflow' | 'account';

interface ItemDetailRef {
  kind: 'lost' | 'found';
  id: number;
}

interface RouteSnapshot {
  tab: TabId;
  q: string;
  status: string;
  category: string;
  page: number;
  detail: ItemDetailRef | null;
}

interface AppHistoryState {
  snapshot: RouteSnapshot;
  appDepth: number;
}

interface TableSpec {
  name: string;
  group: 'Identity & RBAC' | 'Locations & Catalog' | 'Matching & Claims' | 'Handover & Audit';
  pk: string;
  keyConstraints: string;
}

const VALID_TABS: readonly TabId[] = ['overview', 'operations', 'schema', 'workflow', 'account'];
const ITEMS_PER_PAGE = 5;

const SCHEMA_TABLES: TableSpec[] = [
  { name: 'users', group: 'Identity & RBAC', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(email), UNIQUE(id, user_type), CHECK(user_type)' },
  { name: 'participants', group: 'Identity & RBAC', pk: 'user_id (PK, FK)', keyConstraints: 'UNIQUE(student_or_reg_no), FK(user_id, user_type)' },
  { name: 'volunteers', group: 'Identity & RBAC', pk: 'user_id (PK, FK)', keyConstraints: 'UNIQUE(volunteer_badge_no), FK(supervisor_staff_id)' },
  { name: 'staff', group: 'Identity & RBAC', pk: 'user_id (PK, FK)', keyConstraints: 'UNIQUE(employee_code), FK(desk_location_id)' },
  { name: 'roles', group: 'Identity & RBAC', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(code), UNIQUE(name)' },
  { name: 'permissions', group: 'Identity & RBAC', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(code), UNIQUE(resource, action)' },
  { name: 'role_permissions', group: 'Identity & RBAC', pk: '(role_id, permission_id)', keyConstraints: 'M:N bridge between roles and permissions' },
  { name: 'user_roles', group: 'Identity & RBAC', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(user_id, role_id), CHECK(expires_at > assigned_at)' },
  { name: 'locations', group: 'Locations & Catalog', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(code), UNIQUE(building, name)' },
  { name: 'item_categories', group: 'Locations & Catalog', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(code), self-FK(parent_category_id)' },
  { name: 'lost_items', group: 'Locations & Catalog', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(reference_code), custom_category, active dedupe' },
  { name: 'found_items', group: 'Locations & Catalog', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(reference_code), custom_category, custody dedupe' },
  { name: 'item_matches', group: 'Matching & Claims', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(lost_item_id, found_item_id), 1 confirmed per item' },
  { name: 'claims', group: 'Matching & Claims', pk: 'id (BIGINT)', keyConstraints: 'FSM trigger, 1 active claim/user/item, 1 approved/item' },
  { name: 'verifications', group: 'Matching & Claims', pk: 'id (BIGINT)', keyConstraints: 'Trigger blocks verifier = claimant' },
  { name: 'handovers', group: 'Handover & Audit', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(claim_id), UNIQUE(found_item_id), atomic trigger' },
  { name: 'notifications', group: 'Handover & Audit', pk: 'id (BIGINT)', keyConstraints: 'CHECK(is_read <-> read_at consistency)' },
  { name: 'audit_logs', group: 'Handover & Audit', pk: 'id (BIGINT)', keyConstraints: 'Append-only trigger blocks UPDATE/DELETE' },
  { name: 'user_search_history', group: 'Locations & Catalog', pk: 'id (BIGINT)', keyConstraints: 'UNIQUE(user_id, normalized_query), per-user recent searches' },
];

function isValidTab(value: string | null): value is TabId {
  return value !== null && (VALID_TABS as readonly string[]).includes(value);
}

function parseSnapshotFromLocation(): RouteSnapshot {
  if (typeof window === 'undefined') {
    return { tab: 'overview', q: '', status: 'all', category: 'all', page: 1, detail: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get('tab');
  const tab: TabId = isValidTab(rawTab) ? rawTab : 'overview';
  const q = params.get('q') ?? '';
  const status = params.get('status') || 'all';
  const category = params.get('category') || 'all';
  const rawPage = Number(params.get('page') || '1');
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;

  let detail: ItemDetailRef | null = null;
  const rawDetail = params.get('detail');
  if (rawDetail) {
    const [kind, idStr] = rawDetail.split(':');
    const id = Number(idStr);
    if ((kind === 'lost' || kind === 'found') && Number.isInteger(id) && id > 0) {
      detail = { kind, id };
    }
  }

  return { tab, q, status, category, page, detail };
}

function buildUrlFromSnapshot(snapshot: RouteSnapshot): string {
  const params = new URLSearchParams();
  if (snapshot.tab !== 'overview') {
    params.set('tab', snapshot.tab);
  }
  if (snapshot.q.trim()) {
    params.set('q', snapshot.q.trim());
  }
  if (snapshot.status !== 'all') {
    params.set('status', snapshot.status);
  }
  if (snapshot.category !== 'all') {
    params.set('category', snapshot.category);
  }
  if (snapshot.page > 1) {
    params.set('page', String(snapshot.page));
  }
  if (snapshot.detail) {
    params.set('detail', `${snapshot.detail.kind}:${snapshot.detail.id}`);
  }
  const query = params.toString();
  return query ? `${window.location.pathname}?${query}` : window.location.pathname;
}

function formatCategoryDisplay(categoryName: unknown, customCategory: unknown): string {
  const base = typeof categoryName === 'string' && categoryName.trim() ? categoryName.trim() : 'Uncategorized';
  const custom = typeof customCategory === 'string' && customCategory.trim() ? customCategory.trim() : '';
  return custom ? `${base} — ${custom}` : base;
}

export default function App() {
  const initialSnapshot = useMemo(() => parseSnapshotFromLocation(), []);

  const [activeTab, setActiveTab] = useState<TabId>(initialSnapshot.tab);
  const [searchQuery, setSearchQuery] = useState<string>(initialSnapshot.q);
  const [activeSearchQuery, setActiveSearchQuery] = useState<string>(initialSnapshot.q);
  const [statusFilter, setStatusFilter] = useState<string>(initialSnapshot.status);
  const [categoryFilter, setCategoryFilter] = useState<string>(initialSnapshot.category);
  const [currentPage, setCurrentPage] = useState<number>(initialSnapshot.page);
  const [selectedDetail, setSelectedDetail] = useState<ItemDetailRef | null>(initialSnapshot.detail);

  const appDepthRef = useRef<number>(0);
  const [hasPreviousPage, setHasPreviousPage] = useState(false);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthLoading, setHealthLoading] = useState(true);
  const [hasSuperAdmin, setHasSuperAdmin] = useState<boolean>(true);
  const [user, setUser] = useState<AuthUser | null>(null);

  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [byCategory, setByCategory] = useState<
    Array<{ code: string; name: string; lost_count: number; found_count: number }>
  >([]);
  const [byLocation, setByLocation] = useState<
    Array<{ code: string; name: string; is_custody_desk: boolean; lost_reports: number; custody_items: number }>
  >([]);

  const [categories, setCategories] = useState<CategoryRecord[]>([]);
  const [locations, setLocations] = useState<LocationRecord[]>([]);
  const [lostItems, setLostItems] = useState<Array<Record<string, unknown>>>([]);
  const [foundItems, setFoundItems] = useState<Array<Record<string, unknown>>>([]);
  const [matches, setMatches] = useState<Array<Record<string, unknown>>>([]);
  const [claims, setClaims] = useState<Array<Record<string, unknown>>>([]);
  const [handovers, setHandovers] = useState<Array<Record<string, unknown>>>([]);
  const [notifications, setNotifications] = useState<Array<Record<string, unknown>>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<Record<string, unknown>>>([]);
  const [roles, setRoles] = useState<Array<Record<string, unknown>>>([]);

  // Search History & Suggestions state
  const [searchHistory, setSearchHistory] = useState<SearchHistoryEntry[]>([]);
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [itemSuggestions, setItemSuggestions] = useState<SearchSuggestionItem[]>([]);
  const [historySuggestions, setHistorySuggestions] = useState<SearchHistoryEntry[]>([]);
  const [searchExecuting, setSearchExecuting] = useState(false);
  const [searchResults, setSearchResults] = useState<{
    query: string;
    lostItems: Array<Record<string, unknown>>;
    foundItems: Array<Record<string, unknown>>;
  } | null>(null);
  const searchContainerRef = useRef<HTMLDivElement | null>(null);
  const searchDebounceRef = useRef<number | null>(null);
  const lastExecutedSearchRef = useRef<string>('');

  const [authMode, setAuthMode] = useState<'login' | 'register' | 'bootstrap'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [studentOrRegNo, setStudentOrRegNo] = useState('');
  const [employeeCode, setEmployeeCode] = useState('');
  const [authFeedback, setAuthFeedback] = useState<string | null>(null);
  const [opFeedback, setOpFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Lost Item Form
  const [lostTitle, setLostTitle] = useState('');
  const [lostDesc, setLostDesc] = useState('');
  const [lostBrand, setLostBrand] = useState('');
  const [lostColor, setLostColor] = useState('');
  const [lostCategoryId, setLostCategoryId] = useState<number>(0);
  const [lostCustomCategory, setLostCustomCategory] = useState('');
  const [lostLocationId, setLostLocationId] = useState<number>(0);

  // Found Item Form
  const [foundTitle, setFoundTitle] = useState('');
  const [foundDesc, setFoundDesc] = useState('');
  const [foundBrand, setFoundBrand] = useState('');
  const [foundColor, setFoundColor] = useState('');
  const [foundHiddenDetail, setFoundHiddenDetail] = useState('');
  const [foundCategoryId, setFoundCategoryId] = useState<number>(0);
  const [foundCustomCategory, setFoundCustomCategory] = useState('');
  const [foundLocationId, setFoundLocationId] = useState<number>(0);
  const [custodyLocationId, setCustodyLocationId] = useState<number>(0);

  // Claim Submission Form
  const [claimFoundItemId, setClaimFoundItemId] = useState<number>(0);
  const [claimLostItemId, setClaimLostItemId] = useState<number>(0);
  const [claimStatement, setClaimStatement] = useState('');

  // Verification Form
  const [verifyClaimId, setVerifyClaimId] = useState<number>(0);
  const [verifyMethod, setVerifyMethod] = useState('serial_number_match');
  const [verifyStatus, setVerifyStatus] = useState<'passed' | 'failed' | 'pending'>('passed');
  const [verifyEvidence, setVerifyEvidence] = useState('');

  // Handover Form
  const [handoverClaimId, setHandoverClaimId] = useState<number>(0);
  const [handoverLocationId, setHandoverLocationId] = useState<number>(0);
  const [handoverDocType, setHandoverDocType] = useState<'student_id' | 'national_id' | 'fest_pass' | 'staff_id'>('student_id');
  const [handoverLast4, setHandoverLast4] = useState('');
  const [handoverOtpVerified, setHandoverOtpVerified] = useState(true);

  // Staff/Volunteer Provisioning Form (super_admin)
  const [staffEmail, setStaffEmail] = useState('');
  const [staffPassword, setStaffPassword] = useState('');
  const [staffFullName, setStaffFullName] = useState('');
  const [staffUserType, setStaffUserType] = useState<'volunteer' | 'staff'>('volunteer');
  const [staffCode, setStaffCode] = useState('');

  const sortedCategories = useMemo(() => {
    return [...categories].sort((a, b) => {
      const aIsOthers = a.code === 'OTHERS' || a.name.trim().toLowerCase() === 'others';
      const bIsOthers = b.code === 'OTHERS' || b.name.trim().toLowerCase() === 'others';
      if (aIsOthers !== bIsOthers) return aIsOthers ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
  }, [categories]);

  const isLostOthersSelected = useMemo(() => {
    const selected = sortedCategories.find((c) => Number(c.id) === lostCategoryId);
    return selected ? selected.code === 'OTHERS' || selected.name.trim().toLowerCase() === 'others' : false;
  }, [sortedCategories, lostCategoryId]);

  const isFoundOthersSelected = useMemo(() => {
    const selected = sortedCategories.find((c) => Number(c.id) === foundCategoryId);
    return selected ? selected.code === 'OTHERS' || selected.name.trim().toLowerCase() === 'others' : false;
  }, [sortedCategories, foundCategoryId]);

  const currentSnapshot = useCallback(
    (overrides: Partial<RouteSnapshot> = {}): RouteSnapshot => ({
      tab: activeTab,
      q: activeSearchQuery,
      status: statusFilter,
      category: categoryFilter,
      page: currentPage,
      detail: selectedDetail,
      ...overrides,
    }),
    [activeTab, activeSearchQuery, statusFilter, categoryFilter, currentPage, selectedDetail]
  );

  const replaceCurrentUrl = useCallback(
    (overrides: Partial<RouteSnapshot> = {}) => {
      if (typeof window === 'undefined') return;
      const snapshot = currentSnapshot(overrides);
      const state: AppHistoryState = { snapshot, appDepth: appDepthRef.current };
      window.history.replaceState(state, '', buildUrlFromSnapshot(snapshot));
    },
    [currentSnapshot]
  );

  const pushSnapshot = useCallback(
    (overrides: Partial<RouteSnapshot>) => {
      const next = currentSnapshot(overrides);
      setActiveTab(next.tab);
      setActiveSearchQuery(next.q);
      setSearchQuery(next.q);
      setStatusFilter(next.status);
      setCategoryFilter(next.category);
      setCurrentPage(next.page);
      setSelectedDetail(next.detail);
      setSearchDropdownOpen(false);

      if (typeof window !== 'undefined') {
        const nextDepth = appDepthRef.current + 1;
        appDepthRef.current = nextDepth;
        setHasPreviousPage(nextDepth > 0);
        const state: AppHistoryState = { snapshot: next, appDepth: nextDepth };
        window.history.pushState(state, '', buildUrlFromSnapshot(next));
      }
    },
    [currentSnapshot]
  );

  const navigateToTab = useCallback(
    (nextTab: TabId) => {
      if (nextTab === activeTab && !selectedDetail) return;
      pushSnapshot({ tab: nextTab, detail: null });
    },
    [activeTab, selectedDetail, pushSnapshot]
  );

  const openItemDetail = useCallback(
    (kind: 'lost' | 'found', id: number) => {
      pushSnapshot({ detail: { kind, id } });
    },
    [pushSnapshot]
  );

  const handleGoBack = useCallback(() => {
    if (typeof window !== 'undefined' && appDepthRef.current > 0) {
      window.history.back();
      return;
    }
    // No previous application page exists -> fall back to Dashboard while preserving search/filters/pagination
    if (selectedDetail !== null) {
      replaceCurrentUrl({ detail: null });
      setSelectedDetail(null);
      return;
    }
    if (activeTab !== 'overview') {
      pushSnapshot({ tab: 'overview', detail: null });
    }
  }, [activeTab, selectedDetail, pushSnapshot, replaceCurrentUrl]);

  // Initialize history state on mount and listen to browser Back / Forward (popstate)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const existingState = window.history.state as AppHistoryState | null;
    if (existingState && typeof existingState.appDepth === 'number' && existingState.snapshot) {
      appDepthRef.current = existingState.appDepth;
      setHasPreviousPage(existingState.appDepth > 0);
    } else {
      const initState: AppHistoryState = { snapshot: initialSnapshot, appDepth: 0 };
      appDepthRef.current = 0;
      setHasPreviousPage(false);
      window.history.replaceState(initState, '', buildUrlFromSnapshot(initialSnapshot));
    }

    const onPopState = (event: PopStateEvent) => {
      const state = event.state as AppHistoryState | null;
      const restored = state?.snapshot ?? parseSnapshotFromLocation();
      const restoredDepth = typeof state?.appDepth === 'number' ? state.appDepth : 0;
      appDepthRef.current = restoredDepth;
      setHasPreviousPage(restoredDepth > 0);

      lastExecutedSearchRef.current = '';
      setActiveTab(restored.tab);
      setSearchQuery(restored.q);
      setActiveSearchQuery(restored.q);
      setStatusFilter(restored.status);
      setCategoryFilter(restored.category);
      setCurrentPage(restored.page);
      setSelectedDetail(restored.detail ?? null);
      setSearchDropdownOpen(false);
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [initialSnapshot]);

  // Close search dropdown when clicking outside
  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
        setSearchDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, []);

  const loadHealthAndRefs = useCallback(async () => {
    setHealthLoading(true);
    try {
      const res = await api.health();
      setHealth(res.data);
      if (res.data.database.connected && res.data.database.schemaReady) {
        const [catRes, locRes, bootRes, meRes] = await Promise.all([
          api.categories(),
          api.locations(),
          api.bootstrapStatus(),
          api.session(),
        ]);
        if (catRes.ok && catRes.data.categories) {
          setCategories(catRes.data.categories);
          const firstCatId = Number(catRes.data.categories[0]?.id ?? 0);
          if (firstCatId > 0) {
            setLostCategoryId((prev) => prev || firstCatId);
            setFoundCategoryId((prev) => prev || firstCatId);
          }
        }
        if (locRes.ok && locRes.data.locations) {
          setLocations(locRes.data.locations);
          const firstLocId = Number(locRes.data.locations[0]?.id ?? 0);
          const deskLoc = locRes.data.locations.find((l) => l.is_custody_desk) ?? locRes.data.locations[0];
          const deskLocId = Number(deskLoc?.id ?? firstLocId);
          if (firstLocId > 0) {
            setLostLocationId((prev) => prev || firstLocId);
            setFoundLocationId((prev) => prev || firstLocId);
            setCustodyLocationId((prev) => prev || deskLocId);
            setHandoverLocationId((prev) => prev || deskLocId);
          }
        }
        if (bootRes.ok && typeof bootRes.data.hasSuperAdmin === 'boolean') {
          setHasSuperAdmin(bootRes.data.hasSuperAdmin);
        }
        if (meRes.ok && meRes.data.user) {
          setUser(meRes.data.user);
        }
      }
    } catch {
      setHealth(null);
    } finally {
      setHealthLoading(false);
    }
  }, []);

  const refreshSearchHistory = useCallback(async () => {
    if (!user) {
      setSearchHistory([]);
      return;
    }
    setHistoryLoading(true);
    try {
      const res = await api.searchHistory();
      if (res.ok && res.data.history) {
        setSearchHistory(res.data.history);
      }
    } finally {
      setHistoryLoading(false);
    }
  }, [user]);

  const executeSearch = useCallback(
    async (rawQuery: string, recordHistory = true) => {
      const trimmed = rawQuery.trim();
      lastExecutedSearchRef.current = trimmed;
      setSearchQuery(trimmed);
      setActiveSearchQuery(trimmed);
      setSearchDropdownOpen(false);
      setCurrentPage(1);
      replaceCurrentUrl({ q: trimmed, page: 1 });

      if (!trimmed) {
        setSearchResults(null);
        return;
      }
      if (!user) {
        return;
      }

      setSearchExecuting(true);
      try {
        const res = await api.searchItems(trimmed, recordHistory);
        if (res.ok) {
          setSearchResults({
            query: res.data.query ?? trimmed,
            lostItems: res.data.lostItems ?? [],
            foundItems: res.data.foundItems ?? [],
          });
          if (res.data.history) {
            setSearchHistory(res.data.history);
          }
        } else {
          setOpFeedback({ kind: 'err', text: res.data.error || `Search failed (HTTP ${res.status})` });
        }
      } finally {
        setSearchExecuting(false);
      }
    },
    [user, replaceCurrentUrl]
  );

  const loadWorkspaceData = useCallback(async () => {
    if (!user || !health?.database.connected || !health.database.schemaReady) {
      setSummary(null);
      setByCategory([]);
      setByLocation([]);
      setSearchHistory([]);
      return;
    }

    const [statsRes, lostRes, foundRes, matchRes, claimRes, handoverRes, notifRes, histRes] =
      await Promise.all([
        api.dashboardStats(),
        api.lostItems(),
        api.foundItems(),
        api.matches(),
        api.claims(),
        api.handovers(),
        api.notifications(),
        api.searchHistory(),
      ]);

    if (statsRes.ok) {
      if (statsRes.data.summary) setSummary(statsRes.data.summary);
      if (statsRes.data.byCategory) setByCategory(statsRes.data.byCategory);
      if (statsRes.data.byLocation) setByLocation(statsRes.data.byLocation);
    }
    if (lostRes.ok && lostRes.data.items) setLostItems(lostRes.data.items);
    if (foundRes.ok && foundRes.data.items) {
      setFoundItems(foundRes.data.items);
      const claimable = foundRes.data.items.find(
        (f) => f.status === 'in_custody' || f.status === 'matched' || f.status === 'claim_pending'
      );
      if (claimable) setClaimFoundItemId((prev) => prev || Number(claimable.id));
    }
    if (matchRes.ok && matchRes.data.matches) setMatches(matchRes.data.matches);
    if (claimRes.ok && claimRes.data.claims) {
      setClaims(claimRes.data.claims);
      const needsVerify = claimRes.data.claims.find(
        (c) => c.claim_status === 'verification_required' || c.claim_status === 'under_review'
      );
      if (needsVerify) setVerifyClaimId((prev) => prev || Number(needsVerify.id));
      const approved = claimRes.data.claims.find((c) => c.claim_status === 'approved');
      if (approved) setHandoverClaimId((prev) => prev || Number(approved.id));
    }
    if (handoverRes.ok && handoverRes.data.handovers) setHandovers(handoverRes.data.handovers);
    if (notifRes.ok && notifRes.data.notifications) setNotifications(notifRes.data.notifications);
    if (histRes.ok && histRes.data.history) setSearchHistory(histRes.data.history);

    if (user.permissions.includes('audit_logs:read')) {
      const auditRes = await api.auditLogs();
      if (auditRes.ok && auditRes.data.auditLogs) {
        setAuditLogs(auditRes.data.auditLogs);
      }
    } else {
      setAuditLogs([]);
    }

    if (user.permissions.includes('rbac:manage')) {
      const rolesRes = await api.roles();
      if (rolesRes.ok && rolesRes.data.roles) {
        setRoles(rolesRes.data.roles);
      }
    } else {
      setRoles([]);
    }
  }, [user, health?.database.connected, health?.database.schemaReady]);

  useEffect(() => {
    void loadHealthAndRefs();
  }, [loadHealthAndRefs]);

  useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  // Keep searchResults synced if activeSearchQuery exists when user logs in or navigates Back/Forward
  useEffect(() => {
    if (!user || !health?.database.connected || !health.database.schemaReady) return;
    const trimmed = activeSearchQuery.trim();
    if (!trimmed) {
      lastExecutedSearchRef.current = '';
      setSearchResults(null);
      return;
    }
    if (lastExecutedSearchRef.current === trimmed) {
      return;
    }
    let cancelled = false;
    void api.searchItems(trimmed, false).then((res) => {
      if (cancelled || !res.ok) return;
      lastExecutedSearchRef.current = trimmed;
      setSearchResults({
        query: res.data.query ?? trimmed,
        lostItems: res.data.lostItems ?? [],
        foundItems: res.data.foundItems ?? [],
      });
    });
    return () => {
      cancelled = true;
    };
  }, [user, activeSearchQuery, health?.database.connected, health?.database.schemaReady]);

  // Live suggestions while typing
  useEffect(() => {
    if (searchDebounceRef.current) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    const trimmed = searchQuery.trim();
    if (!user || !trimmed) {
      setItemSuggestions([]);
      setHistorySuggestions([]);
      return;
    }

    const lower = trimmed.toLowerCase();
    setHistorySuggestions(
      searchHistory.filter((h) => h.query_text.toLowerCase().includes(lower)).slice(0, 6)
    );

    searchDebounceRef.current = window.setTimeout(() => {
      void api.searchSuggestions(trimmed).then((res) => {
        if (!res.ok) return;
        if (res.data.historyMatches) setHistorySuggestions(res.data.historyMatches);
        if (res.data.itemSuggestions) setItemSuggestions(res.data.itemSuggestions);
      });
    }, 150);

    return () => {
      if (searchDebounceRef.current) {
        window.clearTimeout(searchDebounceRef.current);
      }
    };
  }, [searchQuery, user, searchHistory]);

  const showFeedback = (kind: 'ok' | 'err', text: string) => {
    setOpFeedback({ kind, text });
  };

  const handleSearchInputActivate = () => {
    setSearchDropdownOpen(true);
    if (user && searchQuery.trim() === '') {
      void refreshSearchHistory();
    }
  };

  const handleClearSearchHistory = async () => {
    if (!user) return;
    const res = await api.clearSearchHistory();
    if (res.ok) {
      setSearchHistory([]);
      setHistorySuggestions([]);
    }
  };

  const handleDeleteHistoryEntry = async (id: number) => {
    if (!user) return;
    const res = await api.deleteSearchHistoryItem(id);
    if (res.ok && res.data.history) {
      setSearchHistory(res.data.history);
    }
  };

  const handleFilterStatusChange = (nextStatus: string) => {
    setStatusFilter(nextStatus);
    setCurrentPage(1);
    replaceCurrentUrl({ status: nextStatus, page: 1 });
  };

  const handleFilterCategoryChange = (nextCat: string) => {
    setCategoryFilter(nextCat);
    setCurrentPage(1);
    replaceCurrentUrl({ category: nextCat, page: 1 });
  };

  const handlePageChange = (nextPage: number) => {
    setCurrentPage(nextPage);
    replaceCurrentUrl({ page: nextPage });
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthFeedback(null);
    setSubmitting(true);
    try {
      const res =
        authMode === 'login'
          ? await api.login(email, password)
          : authMode === 'register'
            ? await api.registerParticipant({ email, password, fullName, studentOrRegNo })
            : await api.bootstrapAdmin({ email, password, fullName, employeeCode });

      if (!res.ok || !res.data.token || !res.data.user) {
        setAuthFeedback(res.data.error || `Request returned HTTP ${res.status}`);
        return;
      }
      setAuthToken(res.data.token);
      setUser(res.data.user);
      setPassword('');
      setAuthFeedback('Authenticated against Neon PostgreSQL.');
      if (authMode === 'bootstrap') {
        setHasSuperAdmin(true);
      }
    } catch {
      setAuthFeedback('Failed to reach backend API.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateLostItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLostOthersSelected && lostCustomCategory.trim().length < 2) {
      showFeedback('err', 'Please specify the item category (at least 2 characters) when selecting Others.');
      return;
    }
    const res = await api.createLostItem({
      categoryId: lostCategoryId,
      customCategory: isLostOthersSelected ? lostCustomCategory.trim() : undefined,
      lastSeenLocationId: lostLocationId,
      title: lostTitle,
      description: lostDesc,
      brand: lostBrand || undefined,
      color: lostColor || undefined,
    });
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    setLostTitle('');
    setLostDesc('');
    setLostBrand('');
    setLostColor('');
    setLostCustomCategory('');
    showFeedback('ok', 'Lost item report saved to PostgreSQL.');
    await loadWorkspaceData();
  };

  const handleCreateFoundItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isFoundOthersSelected && foundCustomCategory.trim().length < 2) {
      showFeedback('err', 'Please specify the item category (at least 2 characters) when selecting Others.');
      return;
    }
    const res = await api.createFoundItem({
      categoryId: foundCategoryId,
      customCategory: isFoundOthersSelected ? foundCustomCategory.trim() : undefined,
      foundLocationId,
      custodyLocationId,
      title: foundTitle,
      description: foundDesc,
      brand: foundBrand || undefined,
      color: foundColor || undefined,
      hiddenIdentifyingDetail: foundHiddenDetail || undefined,
    });
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    setFoundTitle('');
    setFoundDesc('');
    setFoundBrand('');
    setFoundColor('');
    setFoundHiddenDetail('');
    setFoundCustomCategory('');
    showFeedback('ok', 'Found item logged into custody in PostgreSQL.');
    await loadWorkspaceData();
  };

  const handleSuggestMatches = async () => {
    const res = await api.suggestMatches();
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    showFeedback('ok', `Match heuristic completed: ${res.data.createdCount ?? 0} new match(es) suggested.`);
    await loadWorkspaceData();
  };

  const handleUpdateMatchStatus = async (matchId: number, status: 'confirmed' | 'rejected') => {
    const res = await api.updateMatchStatus(matchId, status);
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    showFeedback('ok', `Match #${matchId} marked ${status}.`);
    await loadWorkspaceData();
  };

  const handleCreateClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimFoundItemId) {
      showFeedback('err', 'Please select a found item to claim.');
      return;
    }
    const res = await api.createClaim({
      foundItemId: claimFoundItemId,
      lostItemId: claimLostItemId > 0 ? claimLostItemId : undefined,
      ownershipStatement: claimStatement,
    });
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    setClaimStatement('');
    showFeedback('ok', 'Ownership claim submitted.');
    await loadWorkspaceData();
  };

  const handleTransitionClaim = async (claimId: number, nextStatus: string) => {
    let rejectionReason: string | undefined;
    if (nextStatus === 'rejected') {
      rejectionReason = 'Insufficient ownership evidence provided during desk review.';
    }
    const res = await api.transitionClaim(claimId, nextStatus, rejectionReason);
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    showFeedback('ok', `Claim #${claimId} transitioned to ${nextStatus}.`);
    await loadWorkspaceData();
  };

  const handleRecordVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!verifyClaimId) {
      showFeedback('err', 'Select a claim to verify.');
      return;
    }
    const res = await api.recordVerification(verifyClaimId, {
      verificationMethod: verifyMethod,
      verificationStatus: verifyStatus,
      evidenceSummary: verifyEvidence,
      confidenceScore: verifyStatus === 'passed' ? 95 : 25,
    });
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    setVerifyEvidence('');
    showFeedback('ok', `Verification (${verifyStatus}) recorded for Claim #${verifyClaimId}.`);
    await loadWorkspaceData();
  };

  const handleExecuteHandover = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!handoverClaimId) {
      showFeedback('err', 'Select an approved claim for handover.');
      return;
    }
    const res = await api.executeHandover({
      claimId: handoverClaimId,
      handoverLocationId,
      recipientIdDocumentType: handoverDocType,
      recipientIdLast4: handoverLast4,
      handoverOtpVerified: handoverOtpVerified,
    });
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    setHandoverLast4('');
    showFeedback('ok', 'Atomic handover completed across claims, found_items, and lost_items.');
    await loadWorkspaceData();
  };

  const handleCreateStaffOrVolunteer = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await api.createStaffOrVolunteer({
      email: staffEmail,
      password: staffPassword,
      fullName: staffFullName,
      userType: staffUserType,
      code: staffCode || undefined,
    });
    if (!res.ok) {
      showFeedback('err', res.data.error || `Error ${res.status}`);
      return;
    }
    setStaffEmail('');
    setStaffPassword('');
    setStaffFullName('');
    setStaffCode('');
    showFeedback('ok', `Provisioned ${staffUserType} account.`);
  };

  const handleSignOut = () => {
    void api.logout();
    setAuthToken(null);
    setUser(null);
    setSummary(null);
    setByCategory([]);
    setByLocation([]);
    setLostItems([]);
    setFoundItems([]);
    setMatches([]);
    setClaims([]);
    setHandovers([]);
    setNotifications([]);
    setAuditLogs([]);
    setRoles([]);
    lastExecutedSearchRef.current = '';
    setSearchQuery('');
    setActiveSearchQuery('');
    setSearchDropdownOpen(false);
    setSearchHistory([]);
    setSearchResults(null);
    setHistorySuggestions([]);
    setItemSuggestions([]);
    setSelectedDetail(null);
    setAuthMode('login');
    setAuthFeedback(null);
    setOpFeedback(null);
    replaceCurrentUrl({ q: '', detail: null });
  };

  const filteredLostItems = useMemo(() => {
    return lostItems.filter((item) => {
      if (statusFilter !== 'all' && String(item.status) !== statusFilter) return false;
      if (categoryFilter !== 'all' && String(item.category_id) !== categoryFilter) return false;
      return true;
    });
  }, [lostItems, statusFilter, categoryFilter]);

  const filteredFoundItems = useMemo(() => {
    return foundItems.filter((item) => {
      if (statusFilter !== 'all' && String(item.status) !== statusFilter) return false;
      if (categoryFilter !== 'all' && String(item.category_id) !== categoryFilter) return false;
      return true;
    });
  }, [foundItems, statusFilter, categoryFilter]);

  const totalPages = useMemo(() => {
    const maxLen = Math.max(filteredLostItems.length, filteredFoundItems.length, 1);
    return Math.max(1, Math.ceil(maxLen / ITEMS_PER_PAGE));
  }, [filteredLostItems.length, filteredFoundItems.length]);

  const safeCurrentPage = Math.min(currentPage, totalPages);

  const paginatedLostItems = useMemo(() => {
    const start = (safeCurrentPage - 1) * ITEMS_PER_PAGE;
    return filteredLostItems.slice(start, start + ITEMS_PER_PAGE);
  }, [filteredLostItems, safeCurrentPage]);

  const paginatedFoundItems = useMemo(() => {
    const start = (safeCurrentPage - 1) * ITEMS_PER_PAGE;
    return filteredFoundItems.slice(start, start + ITEMS_PER_PAGE);
  }, [filteredFoundItems, safeCurrentPage]);

  const activeDetailItem = useMemo(() => {
    if (!selectedDetail) return null;
    if (selectedDetail.kind === 'lost') {
      return (
        lostItems.find((i) => Number(i.id) === selectedDetail.id) ??
        searchResults?.lostItems.find((i) => Number(i.id) === selectedDetail.id) ??
        null
      );
    }
    return (
      foundItems.find((i) => Number(i.id) === selectedDetail.id) ??
      searchResults?.foundItems.find((i) => Number(i.id) === selectedDetail.id) ??
      null
    );
  }, [selectedDetail, lostItems, foundItems, searchResults]);

  const dbConnected = Boolean(health?.database.connected);
  const isSecondaryView = activeTab !== 'overview' || selectedDetail !== null;

  const renderSearchSection = () => (
    <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
      <div ref={searchContainerRef} className="relative">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void executeSearch(searchQuery, true);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <div className="relative flex-1 min-w-[240px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              aria-label="Search lost and found items"
              placeholder={
                user
                  ? 'Search lost & found items by title, reference, brand, or category...'
                  : 'Sign in from Account tab to search items and recent searches...'
              }
              value={searchQuery}
              disabled={!user}
              onClick={handleSearchInputActivate}
              onFocus={handleSearchInputActivate}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchDropdownOpen(true);
              }}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 py-2.5 pl-9 pr-9 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="Clear search text"
                onClick={() => {
                  setSearchQuery('');
                  setActiveSearchQuery('');
                  setSearchResults(null);
                  replaceCurrentUrl({ q: '' });
                  setSearchDropdownOpen(true);
                  if (user) void refreshSearchHistory();
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <button
            type="submit"
            disabled={!user || searchExecuting}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Search className="h-3.5 w-3.5" />
            {searchExecuting ? 'Searching...' : 'Search'}
          </button>
        </form>

        {user && searchDropdownOpen && (
          <div
            role="listbox"
            aria-label="Search history and suggestions"
            className="absolute left-0 right-0 z-30 mt-2 rounded-xl border border-slate-700 bg-slate-950 p-3 shadow-2xl"
          >
            {searchQuery.trim() === '' ? (
              <div>
                <div className="mb-2 flex items-center justify-between border-b border-slate-800 pb-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                    Recent Searches
                  </span>
                  {searchHistory.length > 0 && (
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void handleClearSearchHistory()}
                      className="inline-flex items-center gap-1 text-xs font-medium text-amber-300 hover:text-amber-200"
                    >
                      <Trash2 className="h-3 w-3" />
                      Clear Search History
                    </button>
                  )}
                </div>
                {historyLoading && searchHistory.length === 0 ? (
                  <p className="py-2 text-xs text-slate-400">Loading recent searches...</p>
                ) : searchHistory.length === 0 ? (
                  <p className="py-2 text-xs text-slate-400">No recent searches</p>
                ) : (
                  <ul className="max-h-60 space-y-1 overflow-y-auto">
                    {searchHistory.map((entry) => (
                      <li
                        key={String(entry.id)}
                        className="flex items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-slate-900"
                      >
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void executeSearch(entry.query_text, true)}
                          className="flex flex-1 items-center gap-2 text-left text-xs text-slate-200 hover:text-emerald-300"
                        >
                          <Clock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                          <span className="truncate">{entry.query_text}</span>
                          <span className="ml-auto font-mono text-[10px] text-slate-500">
                            {entry.search_count}x
                          </span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove ${entry.query_text} from history`}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void handleDeleteHistoryEntry(Number(entry.id))}
                          className="ml-2 rounded p-1 text-slate-500 hover:text-amber-300"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                {historySuggestions.length > 0 && (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Matching Recent Searches
                      </span>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void handleClearSearchHistory()}
                        className="text-[11px] text-amber-300 hover:text-amber-200"
                      >
                        Clear Search History
                      </button>
                    </div>
                    <ul className="space-y-1">
                      {historySuggestions.map((entry) => (
                        <li key={`hm-${String(entry.id)}`}>
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void executeSearch(entry.query_text, true)}
                            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-900 hover:text-emerald-300"
                          >
                            <Clock className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                            <span>{entry.query_text}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div>
                  <span className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Matching Suggestions
                  </span>
                  {itemSuggestions.length === 0 && historySuggestions.length === 0 ? (
                    <p className="py-1 text-xs text-slate-400">
                      Press Enter or click Search to look up &ldquo;{searchQuery.trim()}&rdquo;
                    </p>
                  ) : itemSuggestions.length === 0 ? (
                    <p className="py-1 text-xs text-slate-500">No additional catalog suggestions</p>
                  ) : (
                    <ul className="space-y-1">
                      {itemSuggestions.map((item, idx) => (
                        <li key={`${item.source}-${item.suggestion}-${idx}`}>
                          <button
                            type="button"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void executeSearch(item.suggestion, true)}
                            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-900 hover:text-emerald-300"
                          >
                            <span className="flex items-center gap-2">
                              <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                              <span>{item.suggestion}</span>
                            </span>
                            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                              {item.source.replace('_', ' ')}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {user && activeSearchQuery.trim() !== '' && searchResults && (
        <div className="mt-4 space-y-3 border-t border-slate-800 pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-emerald-300">
              Search Results for &ldquo;{searchResults.query}&rdquo; (
              {searchResults.lostItems.length + searchResults.foundItems.length})
            </h3>
            <button
              type="button"
              onClick={() => void executeSearch('', false)}
              className="text-xs text-slate-400 hover:text-white"
            >
              Clear Search Results
            </button>
          </div>
          {searchResults.lostItems.length === 0 && searchResults.foundItems.length === 0 ? (
            <p className="text-xs text-slate-400">No matching lost or found items found.</p>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {searchResults.lostItems.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-semibold uppercase text-slate-400">
                    Lost Items ({searchResults.lostItems.length})
                  </p>
                  {searchResults.lostItems.map((item) => (
                    <button
                      key={`sr-l-${String(item.id)}`}
                      type="button"
                      onClick={() => openItemDetail('lost', Number(item.id))}
                      className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 text-left text-xs hover:border-emerald-500/40"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-emerald-300">{String(item.reference_code)}</span>
                        <span className="text-slate-400">{String(item.status)}</span>
                      </div>
                      <p className="mt-1 font-medium text-white">{String(item.title)}</p>
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        Category: {formatCategoryDisplay(item.category_name, item.custom_category)}
                      </p>
                    </button>
                  ))}
                </div>
              )}

              {searchResults.foundItems.length > 0 && (
                <div className="space-y-2">
                  <p className="text-[11px] font-semibold uppercase text-slate-400">
                    Found Items ({searchResults.foundItems.length})
                  </p>
                  {searchResults.foundItems.map((item) => (
                    <button
                      key={`sr-f-${String(item.id)}`}
                      type="button"
                      onClick={() => openItemDetail('found', Number(item.id))}
                      className="w-full rounded-lg border border-slate-800 bg-slate-950 p-3 text-left text-xs hover:border-emerald-500/40"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-emerald-300">{String(item.reference_code)}</span>
                        <span className="text-slate-400">{String(item.status)}</span>
                      </div>
                      <p className="mt-1 font-medium text-white">{String(item.title)}</p>
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        Category: {formatCategoryDisplay(item.category_name, item.custom_category)}
                      </p>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 antialiased">
      <header className="border-b border-slate-800 bg-slate-900/70 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-white">
                BAUST CSE Fest — Smart Lost &amp; Found
              </h1>
              <p className="text-xs text-slate-400">
                Normalized PostgreSQL Architecture · RBAC · Transactional Handover System
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div
              className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium ring-1 ${
                dbConnected && health?.database.schemaReady
                  ? 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/30'
                  : 'bg-amber-500/10 text-amber-300 ring-amber-500/30'
              }`}
            >
              <Database className="h-3.5 w-3.5" />
              {healthLoading
                ? 'Checking API...'
                : dbConnected
                  ? `PostgreSQL Connected (${health?.database.tableCount ?? 0} tables)`
                  : 'PostgreSQL Awaiting Connection'}
            </div>
            <button
              type="button"
              onClick={() => void loadHealthAndRefs()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Recheck
            </button>
          </div>
        </div>
      </header>

      <nav className="border-b border-slate-800 bg-slate-900/40">
        <div className="mx-auto flex max-w-6xl flex-wrap gap-1 px-6">
          {(
            [
              { id: 'overview', label: 'Connection & Dashboard', icon: Database },
              { id: 'operations', label: 'Lost & Found Workspace', icon: ClipboardList },
              { id: 'schema', label: '18-Table PostgreSQL Schema', icon: Layers },
              { id: 'workflow', label: 'FSM & Handover Integrity', icon: ArrowRightLeft },
              { id: 'account', label: user ? `Account (${user.roles[0] ?? user.userType})` : 'Sign In / Register', icon: KeyRound },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => navigateToTab(id)}
              className={`flex items-center gap-2 border-b-2 px-4 py-3 text-sm font-medium transition-colors ${
                activeTab === id && !selectedDetail
                  ? 'border-emerald-400 text-emerald-300'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </div>
      </nav>

      <main className="mx-auto max-w-6xl px-6 py-8">
        {isSecondaryView && (
          <div className="mb-6 flex items-center justify-between gap-4">
            <button
              type="button"
              onClick={handleGoBack}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:border-emerald-500/50 hover:bg-slate-800 hover:text-white"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </button>
            <span className="text-xs text-slate-400">
              {selectedDetail
                ? `Item Details (${selectedDetail.kind === 'lost' ? 'Lost Item' : 'Found Item'} #${selectedDetail.id})`
                : hasPreviousPage
                  ? 'Returns to previous page with search, filters & pagination preserved'
                  : 'Returns to Dashboard'}
            </span>
          </div>
        )}

        {selectedDetail ? (
          <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
            {!activeDetailItem ? (
              <div className="space-y-2 text-sm text-slate-300">
                <p>Item details could not be loaded. Sign in or return to the previous page.</p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
                  <div>
                    <span className="font-mono text-xs text-emerald-300">
                      {String(activeDetailItem.reference_code)}
                    </span>
                    <h2 className="mt-1 text-lg font-semibold text-white">
                      {String(activeDetailItem.title)}
                    </h2>
                  </div>
                  <span className="rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-emerald-300">
                    {String(activeDetailItem.status)}
                  </span>
                </div>

                <div className="grid gap-4 text-xs sm:grid-cols-2">
                  <div className="rounded-lg bg-slate-950 p-3">
                    <span className="block text-slate-400">Category</span>
                    <span className="mt-1 block font-medium text-white">
                      {formatCategoryDisplay(activeDetailItem.category_name, activeDetailItem.custom_category)}
                    </span>
                  </div>
                  <div className="rounded-lg bg-slate-950 p-3">
                    <span className="block text-slate-400">
                      {selectedDetail.kind === 'lost' ? 'Last Seen Location' : 'Found / Custody Location'}
                    </span>
                    <span className="mt-1 block font-medium text-white">
                      {selectedDetail.kind === 'lost'
                        ? String(activeDetailItem.location_name ?? '—')
                        : `${String(activeDetailItem.found_location_name ?? '—')} · Custody: ${String(
                            activeDetailItem.custody_location_name ?? '—'
                          )}`}
                    </span>
                  </div>
                  <div className="rounded-lg bg-slate-950 p-3">
                    <span className="block text-slate-400">Brand / Color</span>
                    <span className="mt-1 block font-medium text-white">
                      {String(activeDetailItem.brand ?? '—')} · {String(activeDetailItem.color ?? '—')}
                    </span>
                  </div>
                  <div className="rounded-lg bg-slate-950 p-3">
                    <span className="block text-slate-400">Timestamp</span>
                    <span className="mt-1 block font-medium text-white">
                      {String(
                        selectedDetail.kind === 'lost'
                          ? activeDetailItem.lost_at ?? activeDetailItem.created_at
                          : activeDetailItem.found_at ?? activeDetailItem.created_at
                      )}
                    </span>
                  </div>
                </div>

                <div className="rounded-lg bg-slate-950 p-4 text-xs">
                  <span className="block text-slate-400">Description</span>
                  <p className="mt-1 text-sm text-slate-200">{String(activeDetailItem.description ?? '')}</p>
                  {typeof activeDetailItem.distinctive_marks === 'string' && activeDetailItem.distinctive_marks && (
                    <p className="mt-2 text-slate-400">
                      Distinctive Marks: <span className="text-slate-200">{activeDetailItem.distinctive_marks}</span>
                    </p>
                  )}
                  {typeof activeDetailItem.hidden_identifying_detail === 'string' &&
                    activeDetailItem.hidden_identifying_detail && (
                      <p className="mt-2 text-amber-300">
                        Hidden Identifying Detail (Staff Only): {activeDetailItem.hidden_identifying_detail}
                      </p>
                    )}
                </div>
              </div>
            )}
          </section>
        ) : (
          <>
            {activeTab === 'overview' && (
              <div className="space-y-6">
                {renderSearchSection()}

                {!dbConnected ? (
                  <section className="rounded-xl border border-amber-500/30 bg-amber-950/20 p-6">
                    <div className="flex items-start gap-4">
                      <AlertTriangle className="mt-0.5 h-6 w-6 shrink-0 text-amber-400" />
                      <div className="space-y-2">
                        <h2 className="text-base font-semibold text-amber-200">
                          PostgreSQL Database Not Connected Yet
                        </h2>
                        <p className="text-sm text-slate-300">
                          {health?.database.message ??
                            'Backend API is running, waiting for PostgreSQL credentials.'}
                        </p>
                      </div>
                    </div>
                  </section>
                ) : !health?.database.schemaReady ? (
                  <section className="rounded-xl border border-amber-500/30 bg-amber-950/20 p-6">
                    <div className="flex items-start gap-4">
                      <AlertTriangle className="mt-0.5 h-6 w-6 shrink-0 text-amber-400" />
                      <div className="space-y-3">
                        <h2 className="text-base font-semibold text-amber-200">
                          Connected to PostgreSQL — Migrations Required
                        </h2>
                        <p className="text-sm text-slate-300">{health?.database.message}</p>
                        {health?.database.missingTables && health.database.missingTables.length > 0 && (
                          <div className="rounded-lg bg-slate-900/90 p-3 text-xs text-slate-300 ring-1 ring-slate-800">
                            <span className="font-semibold text-amber-300">
                              Missing Tables ({health.database.missingTables.length}):{' '}
                            </span>
                            {health.database.missingTables.join(', ')}
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                ) : (
                  <section className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-6">
                    <div className="flex items-center gap-3">
                      <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                      <div>
                        <h2 className="text-base font-semibold text-emerald-200">
                          Live Neon PostgreSQL Connection Verified
                        </h2>
                        <p className="text-xs text-slate-300">{health?.database.message}</p>
                      </div>
                    </div>
                  </section>
                )}

                <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
                  {[
                    { label: 'Open Lost Reports', value: summary ? summary.open_lost_items : user ? '0' : 'Sign in' },
                    { label: 'Found In Custody', value: summary ? summary.in_custody_found_items : user ? '0' : 'Sign in' },
                    { label: 'Pending Claims', value: summary ? summary.pending_claims : user ? '0' : 'Sign in' },
                    { label: 'Completed Handovers', value: summary ? summary.total_handovers : user ? '0' : 'Sign in' },
                    { label: 'Recovery Rate', value: summary ? `${summary.recovery_rate_pct}%` : user ? '0%' : 'Sign in' },
                  ].map((card) => (
                    <div
                      key={card.label}
                      className="rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                    >
                      <p className="text-xs font-medium uppercase tracking-wider text-slate-400">
                        {card.label}
                      </p>
                      <p className="mt-2 text-2xl font-semibold text-white">{card.value}</p>
                    </div>
                  ))}
                </section>

                {user && (byCategory.length > 0 || byLocation.length > 0) && (
                  <section className="grid gap-6 lg:grid-cols-2">
                    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                      <h3 className="text-sm font-semibold text-white">Items by Category</h3>
                      <div className="mt-3 space-y-2 text-xs">
                        {byCategory.map((c) => (
                          <div key={c.code} className="flex items-center justify-between rounded bg-slate-950 px-3 py-2">
                            <span className="text-slate-200">{c.name}</span>
                            <span className="font-mono text-slate-400">
                              Lost: {c.lost_count} · Found: {c.found_count}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                      <h3 className="text-sm font-semibold text-white">Campus &amp; Custody Locations</h3>
                      <div className="mt-3 space-y-2 text-xs">
                        {byLocation.map((l) => (
                          <div key={l.code} className="flex items-center justify-between rounded bg-slate-950 px-3 py-2">
                            <span className="text-slate-200">
                              {l.name} {l.is_custody_desk ? '· Desk' : ''}
                            </span>
                            <span className="font-mono text-slate-400">
                              Lost: {l.lost_reports} · In Custody: {l.custody_items}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </section>
                )}
              </div>
            )}

            {activeTab === 'operations' && (
              <div className="space-y-6">
                {renderSearchSection()}

                {!user ? (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 text-sm text-slate-300">
                    Sign in from the <strong className="text-white">Sign In / Register</strong> tab to submit lost or found items, run matching, verify claims, execute handovers, view notifications, and inspect audit logs.
                  </div>
                ) : (
                  <>
                    {opFeedback && (
                      <div
                        className={`rounded-lg border px-4 py-3 text-xs ${
                          opFeedback.kind === 'ok'
                            ? 'border-emerald-500/30 bg-emerald-950/30 text-emerald-200'
                            : 'border-amber-500/30 bg-amber-950/30 text-amber-200'
                        }`}
                      >
                        {opFeedback.text}
                      </div>
                    )}

                    <div className="grid gap-6 lg:grid-cols-2">
                      {user.permissions.includes('lost_items:create') && (
                        <form
                          onSubmit={(e) => void handleCreateLostItem(e)}
                          className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                        >
                          <h3 className="text-sm font-semibold text-white">Report Lost Item</h3>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <select
                              aria-label="Lost item category"
                              value={lostCategoryId}
                              onChange={(e) => {
                                const nextId = Number(e.target.value);
                                setLostCategoryId(nextId);
                                const nextCat = sortedCategories.find((c) => Number(c.id) === nextId);
                                if (nextCat?.code !== 'OTHERS') {
                                  setLostCustomCategory('');
                                }
                              }}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              {sortedCategories.map((c) => (
                                <option key={String(c.id)} value={Number(c.id)}>
                                  {c.name}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label="Lost item last seen location"
                              value={lostLocationId}
                              onChange={(e) => setLostLocationId(Number(e.target.value))}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              {locations.map((l) => (
                                <option key={String(l.id)} value={Number(l.id)}>
                                  {l.name}
                                </option>
                              ))}
                            </select>
                          </div>

                          {isLostOthersSelected && (
                            <div>
                              <label
                                htmlFor="lost-custom-category"
                                className="block text-xs font-medium text-emerald-300"
                              >
                                Specify Item Category
                              </label>
                              <input
                                id="lost-custom-category"
                                type="text"
                                required={isLostOthersSelected}
                                minLength={2}
                                maxLength={100}
                                placeholder="Enter your item category"
                                value={lostCustomCategory}
                                onChange={(e) => setLostCustomCategory(e.target.value)}
                                className="mt-1 w-full rounded-lg border border-emerald-500/50 bg-slate-950 px-3 py-2 text-sm text-white"
                              />
                            </div>
                          )}

                          <input
                            type="text"
                            required
                            minLength={3}
                            placeholder="Item title (e.g., Black Dell Laptop Bag)"
                            value={lostTitle}
                            onChange={(e) => setLostTitle(e.target.value)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                          <div className="grid gap-3 sm:grid-cols-2">
                            <input
                              type="text"
                              placeholder="Brand (optional)"
                              value={lostBrand}
                              onChange={(e) => setLostBrand(e.target.value)}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            />
                            <input
                              type="text"
                              placeholder="Color (optional)"
                              value={lostColor}
                              onChange={(e) => setLostColor(e.target.value)}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            />
                          </div>
                          <textarea
                            required
                            minLength={10}
                            rows={2}
                            placeholder="Detailed description and distinctive marks..."
                            value={lostDesc}
                            onChange={(e) => setLostDesc(e.target.value)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                          <button
                            type="submit"
                            className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                          >
                            Submit Lost Item
                          </button>
                        </form>
                      )}

                      {user.permissions.includes('found_items:create') && (
                        <form
                          onSubmit={(e) => void handleCreateFoundItem(e)}
                          className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                        >
                          <h3 className="text-sm font-semibold text-white">Log Found Item (Custody Intake)</h3>
                          <div className="grid gap-3 sm:grid-cols-3">
                            <select
                              aria-label="Found item category"
                              value={foundCategoryId}
                              onChange={(e) => {
                                const nextId = Number(e.target.value);
                                setFoundCategoryId(nextId);
                                const nextCat = sortedCategories.find((c) => Number(c.id) === nextId);
                                if (nextCat?.code !== 'OTHERS') {
                                  setFoundCustomCategory('');
                                }
                              }}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              {sortedCategories.map((c) => (
                                <option key={String(c.id)} value={Number(c.id)}>
                                  {c.name}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label="Found location"
                              value={foundLocationId}
                              onChange={(e) => setFoundLocationId(Number(e.target.value))}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              {locations.map((l) => (
                                <option key={String(l.id)} value={Number(l.id)}>
                                  Found: {l.name}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label="Custody location"
                              value={custodyLocationId}
                              onChange={(e) => setCustodyLocationId(Number(e.target.value))}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              {locations.map((l) => (
                                <option key={String(l.id)} value={Number(l.id)}>
                                  Custody: {l.name}
                                </option>
                              ))}
                            </select>
                          </div>

                          {isFoundOthersSelected && (
                            <div>
                              <label
                                htmlFor="found-custom-category"
                                className="block text-xs font-medium text-emerald-300"
                              >
                                Specify Item Category
                              </label>
                              <input
                                id="found-custom-category"
                                type="text"
                                required={isFoundOthersSelected}
                                minLength={2}
                                maxLength={100}
                                placeholder="Enter your item category"
                                value={foundCustomCategory}
                                onChange={(e) => setFoundCustomCategory(e.target.value)}
                                className="mt-1 w-full rounded-lg border border-emerald-500/50 bg-slate-950 px-3 py-2 text-sm text-white"
                              />
                            </div>
                          )}

                          <input
                            type="text"
                            required
                            minLength={3}
                            placeholder="Found item title"
                            value={foundTitle}
                            onChange={(e) => setFoundTitle(e.target.value)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                          <div className="grid gap-3 sm:grid-cols-2">
                            <input
                              type="text"
                              placeholder="Brand (optional)"
                              value={foundBrand}
                              onChange={(e) => setFoundBrand(e.target.value)}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            />
                            <input
                              type="text"
                              placeholder="Color (optional)"
                              value={foundColor}
                              onChange={(e) => setFoundColor(e.target.value)}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            />
                          </div>
                          <input
                            type="text"
                            placeholder="Hidden identifying detail (redacted from public catalog)"
                            value={foundHiddenDetail}
                            onChange={(e) => setFoundHiddenDetail(e.target.value)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                          />
                          <textarea
                            required
                            minLength={10}
                            rows={2}
                            placeholder="Public condition description..."
                            value={foundDesc}
                            onChange={(e) => setFoundDesc(e.target.value)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                          <button
                            type="submit"
                            className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                          >
                            Log Found Item
                          </button>
                        </form>
                      )}

                      {user.permissions.includes('claims:create') && (
                        <form
                          onSubmit={(e) => void handleCreateClaim(e)}
                          className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                        >
                          <h3 className="text-sm font-semibold text-white">Submit Ownership Claim</h3>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <select
                              value={claimFoundItemId}
                              onChange={(e) => setClaimFoundItemId(Number(e.target.value))}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              <option value={0}>Select Found Item...</option>
                              {foundItems
                                .filter((f) => f.status !== 'handed_over' && f.status !== 'disposed' && f.status !== 'archived')
                                .map((f) => (
                                  <option key={String(f.id)} value={Number(f.id)}>
                                    {String(f.reference_code)} — {String(f.title)}
                                  </option>
                                ))}
                            </select>
                            <select
                              value={claimLostItemId}
                              onChange={(e) => setClaimLostItemId(Number(e.target.value))}
                              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                            >
                              <option value={0}>Optional: Link Lost Report</option>
                              {lostItems.map((l) => (
                                <option key={String(l.id)} value={Number(l.id)}>
                                  {String(l.reference_code)} — {String(l.title)}
                                </option>
                              ))}
                            </select>
                          </div>
                          <textarea
                            required
                            minLength={15}
                            rows={2}
                            placeholder="Describe secret identifying proof (min 15 chars)..."
                            value={claimStatement}
                            onChange={(e) => setClaimStatement(e.target.value)}
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                          <button
                            type="submit"
                            className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                          >
                            Submit Claim
                          </button>
                        </form>
                      )}

                      <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                        <div className="flex items-center justify-between">
                          <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                            <Bell className="h-4 w-4 text-emerald-400" />
                            Notifications ({notifications.length})
                          </h3>
                          <button
                            type="button"
                            onClick={() => void loadWorkspaceData()}
                            className="text-xs text-emerald-300 hover:underline"
                          >
                            Refresh
                          </button>
                        </div>
                        <div className="max-h-56 space-y-2 overflow-y-auto text-xs">
                          {notifications.length === 0 ? (
                            <p className="text-slate-400">No notifications recorded yet.</p>
                          ) : (
                            notifications.map((n) => (
                              <div key={String(n.id)} className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                                <div className="flex items-center justify-between">
                                  <span className="font-semibold text-white">{String(n.title)}</span>
                                  {!n.is_read && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        void api.markNotificationRead(Number(n.id)).then(() => loadWorkspaceData());
                                      }}
                                      className="text-emerald-400 hover:underline"
                                    >
                                      Mark read
                                    </button>
                                  )}
                                </div>
                                <p className="mt-1 text-slate-400">{String(n.message)}</p>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </div>

                    {(user.permissions.includes('verifications:create') ||
                      user.permissions.includes('handovers:execute')) && (
                      <div className="grid gap-6 lg:grid-cols-2">
                        {user.permissions.includes('verifications:create') && (
                          <form
                            onSubmit={(e) => void handleRecordVerification(e)}
                            className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                          >
                            <h3 className="text-sm font-semibold text-white">Record Claim Verification</h3>
                            <div className="grid gap-3 sm:grid-cols-3">
                              <select
                                value={verifyClaimId}
                                onChange={(e) => setVerifyClaimId(Number(e.target.value))}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              >
                                <option value={0}>Select Claim...</option>
                                {claims.map((c) => (
                                  <option key={String(c.id)} value={Number(c.id)}>
                                    {String(c.claim_code)} ({String(c.claim_status)})
                                  </option>
                                ))}
                              </select>
                              <select
                                value={verifyMethod}
                                onChange={(e) => setVerifyMethod(e.target.value)}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              >
                                <option value="serial_number_match">Serial Match</option>
                                <option value="student_id_check">Student ID Check</option>
                                <option value="unlock_demonstration">Unlock Demo</option>
                                <option value="secret_detail_qa">Secret Detail Q&amp;A</option>
                                <option value="purchase_receipt">Purchase Receipt</option>
                                <option value="witness_confirmation">Witness Confirmation</option>
                              </select>
                              <select
                                value={verifyStatus}
                                onChange={(e) => setVerifyStatus(e.target.value as 'passed' | 'failed' | 'pending')}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              >
                                <option value="passed">Passed</option>
                                <option value="failed">Failed</option>
                                <option value="pending">Pending</option>
                              </select>
                            </div>
                            <input
                              type="text"
                              required
                              minLength={5}
                              placeholder="Verification evidence summary..."
                              value={verifyEvidence}
                              onChange={(e) => setVerifyEvidence(e.target.value)}
                              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                            />
                            <button
                              type="submit"
                              className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                            >
                              Save Verification
                            </button>
                          </form>
                        )}

                        {user.permissions.includes('handovers:execute') && (
                          <form
                            onSubmit={(e) => void handleExecuteHandover(e)}
                            className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                          >
                            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                              <PackageCheck className="h-4 w-4 text-emerald-400" />
                              Execute Atomic Item Handover
                            </h3>
                            <div className="grid gap-3 sm:grid-cols-2">
                              <select
                                value={handoverClaimId}
                                onChange={(e) => setHandoverClaimId(Number(e.target.value))}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              >
                                <option value={0}>Select Approved Claim...</option>
                                {claims
                                  .filter((c) => c.claim_status === 'approved')
                                  .map((c) => (
                                    <option key={String(c.id)} value={Number(c.id)}>
                                      {String(c.claim_code)} — {String(c.found_item_title)}
                                    </option>
                                  ))}
                              </select>
                              <select
                                value={handoverLocationId}
                                onChange={(e) => setHandoverLocationId(Number(e.target.value))}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              >
                                {locations.map((l) => (
                                  <option key={String(l.id)} value={Number(l.id)}>
                                    {l.name}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="grid gap-3 sm:grid-cols-2">
                              <select
                                value={handoverDocType}
                                onChange={(e) =>
                                  setHandoverDocType(
                                    e.target.value as 'student_id' | 'national_id' | 'fest_pass' | 'staff_id'
                                  )
                                }
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              >
                                <option value="student_id">Student ID</option>
                                <option value="national_id">National ID</option>
                                <option value="fest_pass">Fest Pass</option>
                                <option value="staff_id">Staff ID</option>
                              </select>
                              <input
                                type="text"
                                required
                                minLength={2}
                                placeholder="Recipient ID last 4 chars"
                                value={handoverLast4}
                                onChange={(e) => setHandoverLast4(e.target.value)}
                                className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                              />
                            </div>
                            <label className="flex items-center gap-2 text-xs text-slate-300">
                              <input
                                type="checkbox"
                                checked={handoverOtpVerified}
                                onChange={(e) => setHandoverOtpVerified(e.target.checked)}
                              />
                              Recipient identity &amp; confirmation code verified at desk
                            </label>
                            <button
                              type="submit"
                              className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                            >
                              Complete Handover Transaction
                            </button>
                          </form>
                        )}
                      </div>
                    )}

                    {/* Filter & Pagination Bar for Item Listings */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                      <div className="flex flex-wrap items-center gap-3">
                        <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                          Filters
                        </span>
                        <select
                          aria-label="Filter items by status"
                          value={statusFilter}
                          onChange={(e) => handleFilterStatusChange(e.target.value)}
                          className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                        >
                          <option value="all">All Statuses</option>
                          <option value="open">open</option>
                          <option value="in_custody">in_custody</option>
                          <option value="matched">matched</option>
                          <option value="claim_pending">claim_pending</option>
                          <option value="recovered">recovered</option>
                          <option value="handed_over">handed_over</option>
                        </select>
                        <select
                          aria-label="Filter items by category"
                          value={categoryFilter}
                          onChange={(e) => handleFilterCategoryChange(e.target.value)}
                          className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                        >
                          <option value="all">All Categories</option>
                          {sortedCategories.map((c) => (
                            <option key={`flt-${String(c.id)}`} value={String(c.id)}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                        {(statusFilter !== 'all' || categoryFilter !== 'all') && (
                          <button
                            type="button"
                            onClick={() => {
                              setStatusFilter('all');
                              setCategoryFilter('all');
                              setCurrentPage(1);
                              replaceCurrentUrl({ status: 'all', category: 'all', page: 1 });
                            }}
                            className="text-xs text-emerald-300 hover:underline"
                          >
                            Reset Filters
                          </button>
                        )}
                      </div>

                      <div className="flex items-center gap-2 text-xs">
                        <button
                          type="button"
                          disabled={safeCurrentPage <= 1}
                          onClick={() => handlePageChange(safeCurrentPage - 1)}
                          className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                        >
                          Previous
                        </button>
                        <span className="font-mono text-slate-300">
                          Page {safeCurrentPage} of {totalPages}
                        </span>
                        <button
                          type="button"
                          disabled={safeCurrentPage >= totalPages}
                          onClick={() => handlePageChange(safeCurrentPage + 1)}
                          className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                        >
                          Next
                        </button>
                      </div>
                    </div>

                    <div className="grid gap-6 lg:grid-cols-2">
                      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                        <h4 className="text-xs font-semibold uppercase text-slate-400">
                          Lost Items ({filteredLostItems.length})
                        </h4>
                        <ul className="mt-3 max-h-64 space-y-2 overflow-y-auto text-xs">
                          {paginatedLostItems.length === 0 ? (
                            <li className="rounded bg-slate-950 p-3 text-slate-400">
                              No lost items match the current filter.
                            </li>
                          ) : (
                            paginatedLostItems.map((i) => (
                              <li key={String(i.id)}>
                                <button
                                  type="button"
                                  onClick={() => openItemDetail('lost', Number(i.id))}
                                  className="w-full rounded bg-slate-950 p-2.5 text-left hover:bg-slate-800/80"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div>
                                      <span className="font-mono text-emerald-300">{String(i.reference_code)}</span> ·{' '}
                                      <span className="text-white">{String(i.title)}</span>
                                    </div>
                                    <span className="text-slate-400">({String(i.status)})</span>
                                  </div>
                                  <p className="mt-1 text-[11px] text-slate-400">
                                    Category: {formatCategoryDisplay(i.category_name, i.custom_category)}
                                  </p>
                                </button>
                              </li>
                            ))
                          )}
                        </ul>
                      </div>

                      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                        <h4 className="text-xs font-semibold uppercase text-slate-400">
                          Found Items ({filteredFoundItems.length})
                        </h4>
                        <ul className="mt-3 max-h-64 space-y-2 overflow-y-auto text-xs">
                          {paginatedFoundItems.length === 0 ? (
                            <li className="rounded bg-slate-950 p-3 text-slate-400">
                              No found items match the current filter.
                            </li>
                          ) : (
                            paginatedFoundItems.map((i) => (
                              <li key={String(i.id)}>
                                <button
                                  type="button"
                                  onClick={() => openItemDetail('found', Number(i.id))}
                                  className="w-full rounded bg-slate-950 p-2.5 text-left hover:bg-slate-800/80"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div>
                                      <span className="font-mono text-emerald-300">{String(i.reference_code)}</span> ·{' '}
                                      <span className="text-white">{String(i.title)}</span>
                                    </div>
                                    <span className="text-slate-400">({String(i.status)})</span>
                                  </div>
                                  <p className="mt-1 text-[11px] text-slate-400">
                                    Category: {formatCategoryDisplay(i.category_name, i.custom_category)}
                                  </p>
                                </button>
                              </li>
                            ))
                          )}
                        </ul>
                      </div>
                    </div>

                    <div className="grid gap-6 lg:grid-cols-2">
                      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                        <div className="flex items-center justify-between">
                          <h4 className="text-xs font-semibold uppercase text-slate-400">
                            Item Matches ({matches.length})
                          </h4>
                          {user.permissions.includes('matches:suggest') && (
                            <button
                              type="button"
                              onClick={() => void handleSuggestMatches()}
                              className="rounded bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25"
                            >
                              Run Auto-Match
                            </button>
                          )}
                        </div>
                        <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-xs">
                          {matches.map((m) => (
                            <li key={String(m.id)} className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-950 p-2.5">
                              <div>
                                <span className="font-mono text-emerald-300">{String(m.lost_reference_code)}</span>
                                {' ↔ '}
                                <span className="font-mono text-emerald-300">{String(m.found_reference_code)}</span>
                                <span className="ml-2 text-slate-300">
                                  {String(m.match_score)}% ({String(m.match_status)})
                                </span>
                              </div>
                              {user.permissions.includes('matches:confirm') && m.match_status === 'suggested' && (
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    onClick={() => void handleUpdateMatchStatus(Number(m.id), 'confirmed')}
                                    className="text-emerald-400 hover:underline"
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => void handleUpdateMatchStatus(Number(m.id), 'rejected')}
                                    className="text-amber-400 hover:underline"
                                  >
                                    Reject
                                  </button>
                                </div>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>

                      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                        <h4 className="text-xs font-semibold uppercase text-slate-400">
                          Claims ({claims.length}) &amp; Handovers ({handovers.length})
                        </h4>
                        <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-xs">
                          {claims.map((c) => {
                            const status = String(c.claim_status);
                            return (
                              <li key={String(c.id)} className="space-y-1.5 rounded bg-slate-950 p-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div>
                                    <span className="font-mono text-emerald-300">{String(c.claim_code)}</span> ·{' '}
                                    <span className="text-white">{String(c.found_item_title)}</span>{' '}
                                    <span className="text-slate-400">({status})</span>
                                  </div>
                                  {user.permissions.includes('claims:review') && (
                                    <div className="flex flex-wrap gap-2">
                                      {status === 'submitted' && (
                                        <button
                                          type="button"
                                          onClick={() => void handleTransitionClaim(Number(c.id), 'under_review')}
                                          className="text-emerald-400 hover:underline"
                                        >
                                          Start Review
                                        </button>
                                      )}
                                      {status === 'under_review' && (
                                        <button
                                          type="button"
                                          onClick={() => void handleTransitionClaim(Number(c.id), 'verification_required')}
                                          className="text-emerald-400 hover:underline"
                                        >
                                          Require Verification
                                        </button>
                                      )}
                                      {status === 'verification_required' && (
                                        <button
                                          type="button"
                                          onClick={() => void handleTransitionClaim(Number(c.id), 'verified')}
                                          className="text-emerald-400 hover:underline"
                                        >
                                          Mark Verified
                                        </button>
                                      )}
                                      {status === 'verified' && (
                                        <button
                                          type="button"
                                          onClick={() => void handleTransitionClaim(Number(c.id), 'approved')}
                                          className="text-emerald-400 hover:underline"
                                        >
                                          Approve
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </li>
                            );
                          })}
                          {handovers.map((h) => (
                            <li key={`h-${String(h.id)}`} className="rounded bg-slate-950/70 p-2 text-slate-300">
                              <span className="font-mono text-emerald-300">{String(h.handover_code)}</span> ·{' '}
                              Handed to {String(h.recipient_name)} by {String(h.officer_name)}
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {auditLogs.length > 0 && (
                      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
                        <h4 className="text-xs font-semibold uppercase text-slate-400">
                          Recent Audit Logs ({auditLogs.length})
                        </h4>
                        <div className="mt-3 max-h-48 space-y-1.5 overflow-y-auto text-xs">
                          {auditLogs.map((log) => (
                            <div key={String(log.id)} className="flex justify-between rounded bg-slate-950 px-3 py-2">
                              <span className="font-mono text-emerald-300">{String(log.action)}</span>
                              <span className="text-slate-400">
                                {String(log.entity_type)} #{String(log.entity_id ?? '—')}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {activeTab === 'schema' && (
              <div className="space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    Normalized PostgreSQL Schema (18 Core Tables + Search History)
                  </h2>
                  <p className="text-xs text-slate-400">
                    Defined in db/migrations/001_initial_schema.sql, 002_indexes_and_views.sql, 003_triggers_and_rbac_seed.sql, and 004_search_history_and_others_category.sql
                  </p>
                </div>
                <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-900/70">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-slate-800 bg-slate-900 text-xs uppercase text-slate-400">
                      <tr>
                        <th className="px-4 py-3">Table</th>
                        <th className="px-4 py-3">Domain</th>
                        <th className="px-4 py-3">Primary Key</th>
                        <th className="px-4 py-3">Key Constraints &amp; Integrity Rules</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80">
                      {SCHEMA_TABLES.map((t) => (
                        <tr key={t.name} className="hover:bg-slate-800/40">
                          <td className="px-4 py-2.5 font-mono text-xs font-semibold text-emerald-300">
                            {t.name}
                          </td>
                          <td className="px-4 py-2.5 text-xs text-slate-300">{t.group}</td>
                          <td className="px-4 py-2.5 font-mono text-xs text-slate-300">{t.pk}</td>
                          <td className="px-4 py-2.5 text-xs text-slate-400">{t.keyConstraints}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {activeTab === 'workflow' && (
              <div className="grid gap-6 md:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
                  <div className="mb-3 flex items-center gap-2 text-emerald-300">
                    <Search className="h-4 w-4" />
                    <h3 className="text-sm font-semibold">Claim Status Finite State Machine</h3>
                  </div>
                  <ol className="space-y-2 text-xs text-slate-300">
                    <li>1. <code className="text-emerald-300">submitted</code> → <code>under_review</code> | <code>withdrawn</code> | <code>rejected</code></li>
                    <li>2. <code className="text-emerald-300">under_review</code> → <code>verification_required</code> | <code>verified</code> | <code>rejected</code> | <code>withdrawn</code></li>
                    <li>3. <code className="text-emerald-300">verification_required</code> → <code>verified</code> (requires ≥ 1 passed verification)</li>
                    <li>4. <code className="text-emerald-300">verified</code> → <code>approved</code> (partial unique index ensures 1 approved claim per item)</li>
                    <li>5. <code className="text-emerald-300">approved</code> → <code>completed</code> (only via atomic handover transaction)</li>
                  </ol>
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-6">
                  <div className="mb-3 flex items-center gap-2 text-emerald-300">
                    <Lock className="h-4 w-4" />
                    <h3 className="text-sm font-semibold">Atomic Handover &amp; Audit Guarantees</h3>
                  </div>
                  <ul className="space-y-2 text-xs text-slate-300">
                    <li className="flex items-start gap-2">
                      <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      Row-level <code>SELECT ... FOR UPDATE</code> locks on <code>claims</code> and <code>found_items</code> inside <code>BEGIN ... COMMIT</code>.
                    </li>
                    <li className="flex items-start gap-2">
                      <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      PostgreSQL trigger blocks self-verification and ensures <code>handed_over_by_user_id</code> is active staff/volunteer.
                    </li>
                    <li className="flex items-start gap-2">
                      <FileText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      <code>audit_logs</code> rejects <code>UPDATE</code> and <code>DELETE</code> at the database engine level.
                    </li>
                  </ul>
                </div>
              </div>
            )}

            {activeTab === 'account' && (
              <div className="space-y-6">
                <div className="mx-auto max-w-md rounded-xl border border-slate-800 bg-slate-900/70 p-6">
                  {user ? (
                    <div className="space-y-4">
                      <h2 className="text-base font-semibold text-white">Signed In</h2>
                      <div className="space-y-1 text-xs text-slate-300">
                        <p><span className="text-slate-400">Name:</span> {user.fullName}</p>
                        <p><span className="text-slate-400">Email:</span> {user.email}</p>
                        <p><span className="text-slate-400">Type:</span> {user.userType}</p>
                        <p><span className="text-slate-400">Roles:</span> {user.roles.join(', ')}</p>
                      </div>
                      <button
                        type="button"
                        onClick={handleSignOut}
                        className="w-full rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700"
                      >
                        Sign Out
                      </button>
                    </div>
                  ) : (
                    <form onSubmit={(e) => void handleAuthSubmit(e)} className="space-y-4">
                      <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
                        <button
                          type="button"
                          onClick={() => setAuthMode('login')}
                          className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                            authMode === 'login' ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-400'
                          }`}
                        >
                          Sign In
                        </button>
                        <button
                          type="button"
                          onClick={() => setAuthMode('register')}
                          className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                            authMode === 'register' ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-400'
                          }`}
                        >
                          Register Participant
                        </button>
                        {!hasSuperAdmin && (
                          <button
                            type="button"
                            onClick={() => setAuthMode('bootstrap')}
                            className={`rounded-md px-3 py-1.5 text-xs font-medium ${
                              authMode === 'bootstrap' ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-400'
                            }`}
                          >
                            Claim First Admin
                          </button>
                        )}
                      </div>

                      {authMode !== 'login' && (
                        <div>
                          <label className="block text-xs text-slate-400">Full Name</label>
                          <input
                            type="text"
                            required
                            value={fullName}
                            onChange={(e) => setFullName(e.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                        </div>
                      )}

                      {authMode === 'register' && (
                        <div>
                          <label className="block text-xs text-slate-400">Student / Registration No</label>
                          <input
                            type="text"
                            required
                            value={studentOrRegNo}
                            onChange={(e) => setStudentOrRegNo(e.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                        </div>
                      )}

                      {authMode === 'bootstrap' && (
                        <div>
                          <label className="block text-xs text-slate-400">Employee Code</label>
                          <input
                            type="text"
                            required
                            value={employeeCode}
                            onChange={(e) => setEmployeeCode(e.target.value)}
                            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                          />
                        </div>
                      )}

                      <div>
                        <label className="block text-xs text-slate-400">Email</label>
                        <input
                          type="email"
                          required
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-slate-400">Password</label>
                        <input
                          type="password"
                          required
                          minLength={8}
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                        />
                      </div>

                      {authFeedback && (
                        <p className="rounded-md bg-slate-950 p-2.5 text-xs text-amber-300 ring-1 ring-slate-800">
                          {authFeedback}
                        </p>
                      )}

                      <button
                        type="submit"
                        disabled={submitting}
                        className="w-full rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                      >
                        {submitting
                          ? 'Submitting...'
                          : authMode === 'login'
                            ? 'Sign In via PostgreSQL API'
                            : authMode === 'register'
                              ? 'Register Participant'
                              : 'Initialize Super Admin'}
                      </button>
                    </form>
                  )}
                </div>

                {user?.permissions.includes('rbac:manage') && (
                  <div className="mx-auto grid max-w-4xl gap-6 md:grid-cols-2">
                    <form
                      onSubmit={(e) => void handleCreateStaffOrVolunteer(e)}
                      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-5"
                    >
                      <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
                        <UserPlus className="h-4 w-4 text-emerald-400" />
                        Provision Staff or Volunteer
                      </h3>
                      <input
                        type="text"
                        required
                        placeholder="Full Name"
                        value={staffFullName}
                        onChange={(e) => setStaffFullName(e.target.value)}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                      />
                      <input
                        type="email"
                        required
                        placeholder="Email"
                        value={staffEmail}
                        onChange={(e) => setStaffEmail(e.target.value)}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                      />
                      <div className="grid gap-3 sm:grid-cols-2">
                        <select
                          value={staffUserType}
                          onChange={(e) => setStaffUserType(e.target.value as 'volunteer' | 'staff')}
                          className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                        >
                          <option value="volunteer">Volunteer</option>
                          <option value="staff">Staff (Desk Officer)</option>
                        </select>
                        <input
                          type="text"
                          placeholder="Badge / Emp Code"
                          value={staffCode}
                          onChange={(e) => setStaffCode(e.target.value)}
                          className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                        />
                      </div>
                      <input
                        type="password"
                        required
                        minLength={8}
                        placeholder="Password (min 8 chars)"
                        value={staffPassword}
                        onChange={(e) => setStaffPassword(e.target.value)}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                      />
                      <button
                        type="submit"
                        className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                      >
                        Create Account
                      </button>
                    </form>

                    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                      <h3 className="text-sm font-semibold text-white">RBAC Roles Matrix ({roles.length})</h3>
                      <div className="mt-3 space-y-2 text-xs">
                        {roles.map((r) => (
                          <div key={String(r.id)} className="rounded bg-slate-950 p-2.5">
                            <span className="font-mono text-emerald-300">{String(r.code)}</span> ·{' '}
                            <span className="text-white">{String(r.name)}</span>
                            <p className="mt-1 text-slate-400">
                              {Array.isArray(r.permissions) ? `${r.permissions.length} permissions` : ''}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
