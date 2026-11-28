export interface DatabaseHealth {
  connected: boolean;
  configured: boolean;
  driverAvailable: boolean;
  missingEnvVars: string[];
  serverVersion: string | null;
  schemaReady: boolean;
  tableCount: number;
  existingTables: string[];
  missingTables: string[];
  schemaDetails?: {
    foreignKeyCount: number;
    indexCount: number;
    triggerCount: number;
    views: string[];
    seedCounts: {
      roles: number;
      permissions: number;
      rolePermissions: number;
      categories: number;
      locations: number;
    };
  };
  message: string;
}

export interface HealthResponse {
  service: string;
  status: string;
  timestamp: string;
  database: DatabaseHealth;
}

export interface AuthUser {
  id: number;
  publicId: string;
  email: string;
  fullName: string;
  userType: 'participant' | 'volunteer' | 'staff';
  roles: string[];
  permissions: string[];
}

export interface DashboardSummary {
  total_lost_items: string;
  open_lost_items: string;
  recovered_lost_items: string;
  total_found_items: string;
  in_custody_found_items: string;
  handed_over_found_items: string;
  suggested_matches: string;
  confirmed_matches: string;
  total_claims: string;
  pending_claims: string;
  approved_claims: string;
  total_handovers: string;
  recovery_rate_pct: string;
}

export interface CategoryRecord {
  id: number | string;
  code: string;
  name: string;
}

export interface LocationRecord {
  id: number | string;
  code: string;
  name: string;
  building: string;
  is_custody_desk: boolean;
}

export interface SearchHistoryEntry {
  id: string;
  query_text: string;
  search_count: number;
  last_searched_at: string;
}

export interface SearchSuggestionItem {
  suggestion: string;
  source: string;
}

// Stored strictly in memory (never localStorage or sessionStorage).
let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {}
): Promise<{ ok: boolean; status: number; data: T }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }

  const response = await fetch(url, { ...init, headers, credentials: 'include' });
  const rawText = await response.text();
  let data: T;
  try {
    data = (rawText ? JSON.parse(rawText) : {}) as T;
  } catch {
    data = { error: rawText || `HTTP ${response.status}` } as T;
  }
  return { ok: response.ok, status: response.status, data };
}

export const api = {
  health: () => requestJson<HealthResponse>('/api/health'),
  bootstrapStatus: () =>
    requestJson<{ hasSuperAdmin?: boolean; error?: string }>('/api/auth/bootstrap-status'),
  bootstrapAdmin: (payload: {
    email: string;
    password: string;
    fullName: string;
    employeeCode?: string;
    designation?: string;
  }) =>
    requestJson<{ token?: string; user?: AuthUser; error?: string }>('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  login: (email: string, password: string) =>
    requestJson<{ token?: string; user?: AuthUser; error?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  registerParticipant: (payload: {
    email: string;
    password: string;
    fullName: string;
    studentOrRegNo: string;
    institution?: string;
    department?: string;
  }) =>
    requestJson<{ token?: string; user?: AuthUser; error?: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  logout: () =>
    requestJson<{ loggedOut?: boolean; error?: string }>('/api/auth/logout', {
      method: 'POST',
    }),
  session: () => requestJson<{ authenticated?: boolean; user?: AuthUser | null; error?: string }>('/api/auth/session'),
  me: () => requestJson<{ user?: AuthUser; error?: string }>('/api/auth/me'),
  dashboardStats: () =>
    requestJson<{
      summary?: DashboardSummary;
      byCategory?: Array<{ code: string; name: string; lost_count: number; found_count: number }>;
      byLocation?: Array<{
        code: string;
        name: string;
        is_custody_desk: boolean;
        lost_reports: number;
        custody_items: number;
      }>;
      error?: string;
    }>('/api/dashboard/stats'),
  categories: () =>
    requestJson<{ categories?: CategoryRecord[]; error?: string }>('/api/categories'),
  locations: () =>
    requestJson<{ locations?: LocationRecord[]; error?: string }>('/api/locations'),
  lostItems: () =>
    requestJson<{ items?: Array<Record<string, unknown>>; error?: string }>('/api/lost-items'),
  createLostItem: (payload: {
    categoryId: number;
    customCategory?: string;
    lastSeenLocationId: number;
    title: string;
    description: string;
    brand?: string;
    color?: string;
    serialNumber?: string;
    distinctiveMarks?: string;
  }) =>
    requestJson<{ item?: Record<string, unknown>; error?: string }>('/api/lost-items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  foundItems: () =>
    requestJson<{ items?: Array<Record<string, unknown>>; error?: string }>('/api/found-items'),
  createFoundItem: (payload: {
    categoryId: number;
    customCategory?: string;
    foundLocationId: number;
    custodyLocationId: number;
    title: string;
    description: string;
    brand?: string;
    color?: string;
    serialNumber?: string;
    hiddenIdentifyingDetail?: string;
  }) =>
    requestJson<{ item?: Record<string, unknown>; error?: string }>('/api/found-items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  matches: () =>
    requestJson<{ matches?: Array<Record<string, unknown>>; error?: string }>('/api/matches'),
  suggestMatches: () =>
    requestJson<{ createdCount?: number; matches?: Array<Record<string, unknown>>; error?: string }>(
      '/api/matches/suggest',
      { method: 'POST' }
    ),
  updateMatchStatus: (matchId: number, matchStatus: 'confirmed' | 'rejected' | 'expired', notes?: string) =>
    requestJson<{ match?: Record<string, unknown>; error?: string }>(`/api/matches/${matchId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ matchStatus, notes }),
    }),
  claims: () =>
    requestJson<{ claims?: Array<Record<string, unknown>>; error?: string }>('/api/claims'),
  createClaim: (payload: {
    foundItemId: number;
    lostItemId?: number;
    matchId?: number;
    ownershipStatement: string;
  }) =>
    requestJson<{ claim?: Record<string, unknown>; error?: string }>('/api/claims', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  transitionClaim: (claimId: number, nextStatus: string, rejectionReason?: string) =>
    requestJson<{ claim?: Record<string, unknown>; error?: string }>(
      `/api/claims/${claimId}/transition`,
      {
        method: 'PATCH',
        body: JSON.stringify({ nextStatus, rejectionReason }),
      }
    ),
  recordVerification: (
    claimId: number,
    payload: {
      verificationMethod: string;
      verificationStatus: 'pending' | 'passed' | 'failed';
      evidenceSummary: string;
      confidenceScore?: number;
    }
  ) =>
    requestJson<{ verification?: Record<string, unknown>; error?: string }>(
      `/api/claims/${claimId}/verifications`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  handovers: () =>
    requestJson<{ handovers?: Array<Record<string, unknown>>; error?: string }>('/api/handovers'),
  executeHandover: (payload: {
    claimId: number;
    handoverLocationId: number;
    recipientIdDocumentType: 'student_id' | 'national_id' | 'fest_pass' | 'staff_id';
    recipientIdLast4: string;
    handoverOtpVerified: boolean;
    notes?: string;
  }) =>
    requestJson<{ handover?: Record<string, unknown>; error?: string }>('/api/handovers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  notifications: () =>
    requestJson<{ notifications?: Array<Record<string, unknown>>; error?: string }>(
      '/api/notifications'
    ),
  markNotificationRead: (id: number) =>
    requestJson<{ notification?: Record<string, unknown>; error?: string }>(
      `/api/notifications/${id}/read`,
      { method: 'PATCH' }
    ),
  auditLogs: () =>
    requestJson<{ auditLogs?: Array<Record<string, unknown>>; error?: string }>('/api/audit-logs'),
  roles: () =>
    requestJson<{ roles?: Array<Record<string, unknown>>; error?: string }>('/api/admin/roles'),
  createStaffOrVolunteer: (payload: {
    email: string;
    password: string;
    fullName: string;
    userType: 'staff' | 'volunteer';
    code?: string;
    designation?: string;
  }) =>
    requestJson<{ user?: Record<string, unknown>; error?: string }>('/api/admin/staff', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  searchHistory: () =>
    requestJson<{ history?: SearchHistoryEntry[]; error?: string }>('/api/search/history'),
  clearSearchHistory: () =>
    requestJson<{ cleared?: boolean; history?: SearchHistoryEntry[]; error?: string }>(
      '/api/search/history',
      { method: 'DELETE' }
    ),
  deleteSearchHistoryItem: (id: number) =>
    requestJson<{ history?: SearchHistoryEntry[]; error?: string }>(
      `/api/search/history/${id}`,
      { method: 'DELETE' }
    ),
  searchSuggestions: (q: string) =>
    requestJson<{
      query?: string;
      historyMatches?: SearchHistoryEntry[];
      itemSuggestions?: SearchSuggestionItem[];
      error?: string;
    }>(`/api/search/suggestions?q=${encodeURIComponent(q)}`),
  searchItems: (q: string, recordHistory = true) =>
    requestJson<{
      query?: string;
      lostItems?: Array<Record<string, unknown>>;
      foundItems?: Array<Record<string, unknown>>;
      history?: SearchHistoryEntry[];
      error?: string;
    }>(`/api/search?q=${encodeURIComponent(q)}&recordHistory=${recordHistory ? 'true' : 'false'}`),
};
