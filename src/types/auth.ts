export interface JwtUser {
  id: string;
  email?: string;
  role?: string;
  permissions?: string[];
  /**
   * When true, the session is impersonating a user in read-only mode.
   * Enforced at the middleware/RBAC layer and reflected in DB permissions.
   */
  readOnly?: boolean;
  impersonatedBy?: string;
  [key: string]: unknown;
}

export interface UserPermissions {
  permissions: string[];
  /**
   * Mirrors the impersonation readOnly claim so RBAC decisions can enforce
   * read-only access even when middleware is bypassed.
   */
  readOnly?: boolean;
}
