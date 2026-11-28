export type UserType = 'participant' | 'volunteer' | 'staff';
export type AccountStatus = 'active' | 'suspended' | 'deactivated';

export type LostItemStatus =
  | 'open'
  | 'matched'
  | 'claim_in_progress'
  | 'recovered'
  | 'closed'
  | 'cancelled';

export type FoundItemStatus =
  | 'in_custody'
  | 'matched'
  | 'claim_pending'
  | 'handed_over'
  | 'disposed'
  | 'archived';

export type MatchMethod =
  | 'auto_heuristic'
  | 'manual_staff'
  | 'volunteer_suggested'
  | 'claim_linked';

export type MatchStatus = 'suggested' | 'confirmed' | 'rejected' | 'expired';

export type ClaimStatus =
  | 'submitted'
  | 'under_review'
  | 'verification_required'
  | 'verified'
  | 'approved'
  | 'rejected'
  | 'withdrawn'
  | 'completed';

export type VerificationMethod =
  | 'student_id_check'
  | 'serial_number_match'
  | 'unlock_demonstration'
  | 'secret_detail_qa'
  | 'purchase_receipt'
  | 'witness_confirmation';

export type VerificationStatus = 'pending' | 'passed' | 'failed';

export type RecipientDocumentType =
  | 'student_id'
  | 'national_id'
  | 'fest_pass'
  | 'staff_id';

export type NotificationType =
  | 'match_found'
  | 'claim_submitted'
  | 'claim_status_changed'
  | 'verification_requested'
  | 'handover_completed'
  | 'system_alert';

export interface AuthenticatedUser {
  id: number;
  publicId: string;
  email: string;
  fullName: string;
  userType: UserType;
  roles: string[];
  permissions: string[];
}

export interface DatabaseHealthReport {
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

export const ALLOWED_CLAIM_TRANSITIONS: Record<ClaimStatus, ClaimStatus[]> = {
  submitted: ['under_review', 'withdrawn', 'rejected'],
  under_review: ['verification_required', 'verified', 'rejected', 'withdrawn'],
  verification_required: ['verified', 'rejected', 'withdrawn'],
  verified: ['approved', 'rejected'],
  approved: ['completed', 'rejected'],
  rejected: [],
  withdrawn: [],
  completed: [],
};
