import React, { useState, useRef, useEffect } from 'react';
import {
  LogIn,
  UserPlus,
  LogOut,
  ChevronDown,
  Code2,
  Shield,
} from 'lucide-react';
import { StatusBadge } from './StatusBadge';
import { HealthResponse, ProviderStatusResponse, ProviderConfig } from '../types/translation';
import { AppView } from '../types/auth';
import { useAuth } from '../context/AuthContext';
import logoImg from '../assets/mehtys-logo.jpeg';

interface HeaderProps {
  backendHealth: HealthResponse | null;
  providerStatus: ProviderStatusResponse | null;
  isLoadingStatus: boolean;
  onRefreshStatus: () => void;
  currentProviderConfig: ProviderConfig;
  onOpenSettings: () => void;
  currentView: AppView;
  onNavigate: (view: AppView) => void;
}

export const Header: React.FC<HeaderProps> = ({
  backendHealth,
  providerStatus,
  isLoadingStatus,
  onRefreshStatus,
  currentProviderConfig,
  onOpenSettings,
  currentView,
  onNavigate,
}) => {
  const { user, isAuthenticated, logout } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape);
    };
  }, []);

  const initials = user
    ? user.name
        .split(/\s+/)
        .map((n) => n[0])
        .join('')
        .toUpperCase()
        .slice(0, 2)
    : '';

  const handleLogoutClick = async () => {
    setMenuOpen(false);
    await logout();
    if (currentView === 'account') {
      onNavigate('login');
    }
  };

  return (
    <header className="workspace-header">
      <button
        type="button"
        className="brand-lockup brand-lockup-btn"
        onClick={() => onNavigate('workspace')}
        title="MTCB — Back to Translator Workspace"
      >
        <div className="brand-symbol">
          <img src={logoImg} alt="MEHTYS Logo" className="brand-logo-img" />
        </div>
        <div className="brand-text">
          <div className="brand-heading">
            <span className="brand-acronym">MTCB</span>
            <span className="brand-divider">|</span>
            <span className="brand-name">MEHTYS CODE BRIDGE</span>
          </div>
          <span className="brand-subtitle">
            Python &harr; JavaScript Semantic Code Translator &amp; Sandbox
          </span>
        </div>
      </button>

      <div className="header-status-group">
        <StatusBadge
          backendHealth={backendHealth}
          providerStatus={providerStatus}
          isLoading={isLoadingStatus}
          onRefresh={onRefreshStatus}
          currentProviderConfig={currentProviderConfig}
          onOpenSettings={onOpenSettings}
        />

        <div className="header-right-actions">
          {isAuthenticated && user ? (
            <div className="account-menu-wrapper" ref={menuRef}>
              <button
                type="button"
                className={`btn-header-auth logged-in ${menuOpen ? 'open' : ''}`}
                onClick={() => setMenuOpen((prev) => !prev)}
                aria-expanded={menuOpen}
                aria-haspopup="menu"
                title={`Signed in as ${user.name} (${user.email})`}
              >
                {user.avatar_url ? (
                  <img
                    src={user.avatar_url}
                    alt={user.name}
                    className="auth-avatar-img"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="auth-avatar-pill">{initials}</span>
                )}
                <span className="auth-user-name">{user.name || user.email}</span>
                <ChevronDown size={14} className={`account-chevron ${menuOpen ? 'rotated' : ''}`} />
              </button>

              {menuOpen && (
                <div className="account-menu-dropdown" role="menu">
                  <div className="account-menu-header">
                    <div className="account-menu-name">{user.name}</div>
                    <div className="account-menu-email">{user.email}</div>
                  </div>
                  <div className="account-menu-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className={`account-menu-item ${currentView === 'workspace' ? 'active' : ''}`}
                    onClick={() => {
                      setMenuOpen(false);
                      onNavigate('workspace');
                    }}
                  >
                    <Code2 size={14} />
                    <span>Translator Workspace</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={`account-menu-item ${currentView === 'account' ? 'active' : ''}`}
                    onClick={() => {
                      setMenuOpen(false);
                      onNavigate('account');
                    }}
                  >
                    <Shield size={14} />
                    <span>Account &amp; Developer Links</span>
                  </button>
                  <div className="account-menu-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className="account-menu-item danger"
                    onClick={handleLogoutClick}
                  >
                    <LogOut size={14} />
                    <span>Sign Out</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="header-guest-auth">
              <button
                type="button"
                className={`btn-header-auth ${currentView === 'login' ? 'active-route' : ''}`}
                onClick={() => onNavigate('login')}
                title="Sign in to MTCB"
              >
                <LogIn size={14} />
                <span>Sign In</span>
              </button>
              <button
                type="button"
                className={`btn-header-auth-primary ${currentView === 'register' ? 'active-route' : ''}`}
                onClick={() => onNavigate('register')}
                title="Create an MTCB account"
              >
                <UserPlus size={14} />
                <span className="hide-xs-label">Create Account</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};
