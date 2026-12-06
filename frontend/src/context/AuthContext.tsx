import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { GoogleOAuthStatus, LoginData, RegisterData, UserProfile } from '../types/auth';
import * as authService from '../services/auth';

interface AuthContextType {
  user: UserProfile | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  oauthError: string | null;
  googleStatus: GoogleOAuthStatus | null;
  isGoogleStatusLoading: boolean;
  clearOAuthError: () => void;
  refreshGoogleStatus: () => Promise<void>;
  login: (data: LoginData) => Promise<void>;
  register: (data: RegisterData) => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [googleStatus, setGoogleStatus] = useState<GoogleOAuthStatus | null>(null);
  const [isGoogleStatusLoading, setIsGoogleStatusLoading] = useState<boolean>(true);

  const refreshProfile = useCallback(async () => {
    try {
      const profile = await authService.fetchCurrentProfile();
      setUser(profile);
    } catch {
      setUser(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const refreshGoogleStatus = useCallback(async () => {
    setIsGoogleStatusLoading(true);
    try {
      const status = await authService.fetchGoogleOAuthStatus();
      setGoogleStatus(status);
    } catch {
      setGoogleStatus({
        configured: false,
        provider: 'google',
        login_url: '/api/auth/google/login',
        redirect_uri: `${window.location.origin}/api/auth/google/callback`,
        required_env_vars: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
        message: 'Google OAuth configuration status could not be verified.',
      });
    } finally {
      setIsGoogleStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    const { token, authError } = authService.extractAndClearOAuthRedirectParams();
    if (token) {
      authService.storeAuthToken(token);
    }
    if (authError) {
      setOauthError(authError);
    }
    refreshProfile();
    refreshGoogleStatus();
  }, [refreshProfile, refreshGoogleStatus]);

  const clearOAuthError = useCallback(() => {
    setOauthError(null);
  }, []);

  const login = async (data: LoginData) => {
    setOauthError(null);
    const res = await authService.login(data);
    setUser(res.user);
  };

  const register = async (data: RegisterData) => {
    setOauthError(null);
    const res = await authService.register(data);
    setUser(res.user);
  };

  const logout = async () => {
    await authService.logout();
    setUser(null);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        isAuthenticated: !!user,
        isLoading,
        oauthError,
        googleStatus,
        isGoogleStatusLoading,
        clearOAuthError,
        refreshGoogleStatus,
        login,
        register,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextType {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
