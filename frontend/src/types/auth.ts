export interface UserProfile {
  id: number;
  name: string;
  email: string;
  auth_provider?: 'local' | 'google' | 'local+google' | string;
  avatar_url?: string | null;
  created_at: string;
  last_login_at?: string | null;
}

export interface AuthResponse {
  user: UserProfile;
  token: string;
  token_type: string;
}

export interface RegisterData {
  name: string;
  email: string;
  password: string;
}

export interface LoginData {
  email: string;
  password: string;
}

export interface GoogleOAuthStatus {
  configured: boolean;
  provider: string;
  login_url: string;
  redirect_uri: string;
  required_env_vars: string[];
  message: string;
}

export type AppView = 'workspace' | 'login' | 'register' | 'account';
