import React, { useState, useEffect } from 'react';
import {
  LogIn,
  UserPlus,
  Mail,
  Lock,
  User as UserIcon,
  Eye,
  EyeOff,
  AlertCircle,
  Loader2,
  CheckCircle2,
  LogOut,
  Shield,
  ArrowLeft,
  GitBranch,
  FileCode2,
  FolderGit2,
  Info,
  Clock,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getGoogleLoginRedirectUrl } from '../services/auth';
import { AppView } from '../types/auth';

interface AuthPageProps {
  mode: Exclude<AppView, 'workspace'>;
  onNavigate: (view: AppView) => void;
}

const GoogleLogoSvg: React.FC = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
    <path
      fill="#4285F4"
      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
    />
    <path
      fill="#34A853"
      d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.1.74-2.51 1.18-4.22 1.18-3.25 0-6.01-2.19-7-5.15H1.01v3.14C3.05 21.2 7.24 24 12 24Z"
    />
    <path
      fill="#FBBC05"
      d="M5 14.02c-.25-.74-.39-1.54-.39-2.36 0-.82.14-1.62.39-2.36V6.16H1.01C.37 7.45 0 8.9 0 11.66c0 2.76.37 4.21 1.01 5.5L5 14.02Z"
    />
    <path
      fill="#EA4335"
      d="M12 4.75c1.79 0 3.41.62 4.68 1.83l3.51-3.51C18.07 1.19 15.3 0 12 0 7.24 0 3.05 2.8 1.01 6.84L5 9.98c.99-2.96 3.75-5.23 7-5.23Z"
    />
  </svg>
);

const GitHubLogoSvg: React.FC = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path
      fillRule="evenodd"
      clipRule="evenodd"
      d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z"
    />
  </svg>
);

export const AuthPage: React.FC<AuthPageProps> = ({ mode, onNavigate }) => {
  const {
    user,
    isAuthenticated,
    oauthError,
    googleStatus,
    isGoogleStatusLoading,
    clearOAuthError,
    login,
    register,
    logout,
  } = useAuth();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isGoogleRedirecting, setIsGoogleRedirecting] = useState(false);
  const [showGoogleSetupInfo, setShowGoogleSetupInfo] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const activeTab: 'login' | 'register' = mode === 'register' ? 'register' : 'login';

  useEffect(() => {
    setErrorMsg(null);
    setSuccessMsg(null);
    setShowPassword(false);
  }, [mode]);

  const validateEmail = (val: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val.trim());

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    clearOAuthError();

    const trimmedEmail = email.trim();
    if (activeTab === 'register' && name.trim().length < 2) {
      setErrorMsg('Full name must be at least 2 characters.');
      return;
    }
    if (!validateEmail(trimmedEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }
    if (activeTab === 'register' && password.length < 8) {
      setErrorMsg('Password must be at least 8 characters long.');
      return;
    }
    if (activeTab === 'login' && !password) {
      setErrorMsg('Please enter your password.');
      return;
    }

    setIsSubmitting(true);
    try {
      if (activeTab === 'login') {
        await login({ email: trimmedEmail, password });
        setSuccessMsg('Signed in successfully. Opening your workspace...');
      } else {
        await register({ name: name.trim(), email: trimmedEmail, password });
        setSuccessMsg('Account created successfully. Opening your workspace...');
      }
      setPassword('');
      setTimeout(() => {
        onNavigate('workspace');
      }, 450);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Authentication failed. Please check your details and try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleGoogleContinue = () => {
    setErrorMsg(null);
    clearOAuthError();
    if (!googleStatus?.configured) {
      setShowGoogleSetupInfo((prev) => !prev);
      return;
    }
    setIsGoogleRedirecting(true);
    window.location.assign(getGoogleLoginRedirectUrl('/'));
  };

  const handleLogout = async () => {
    setIsSubmitting(true);
    try {
      await logout();
      setSuccessMsg('You have been signed out.');
      onNavigate('login');
    } finally {
      setIsSubmitting(false);
    }
  };

  const initials = user
    ? user.name
        .split(/\s+/)
        .map((n) => n[0])
        .join('')
        .toUpperCase()
        .slice(0, 2)
    : 'MT';

  const providerLabel =
    user?.auth_provider === 'google'
      ? 'Google OAuth 2.0'
      : user?.auth_provider === 'local+google'
      ? 'Google + Email Account'
      : 'Email & Password';

  return (
    <div className="auth-page-wrapper">
      <div className="auth-page-topbar">
        <button
          type="button"
          className="btn-back-workspace"
          onClick={() => onNavigate('workspace')}
        >
          <ArrowLeft size={15} />
          <span>{isAuthenticated ? 'Back to Translator' : 'Continue as Guest'}</span>
        </button>

        <div className="auth-topbar-note">
          <Shield size={14} />
          <span>Optional account &bull; Guest translation always enabled</span>
        </div>
      </div>

      <div className="auth-page-grid">
        {/* LEFT COLUMN: Authentication Form or Signed-In Account Overview */}
        <section className="auth-surface-card" aria-label={isAuthenticated ? 'Account profile' : 'Authentication'}>
          {isAuthenticated && user ? (
            <div className="account-profile-panel">
              <div className="account-card-header">
                <h2>MTCB Account</h2>
                <p>Manage your session, profile identity, and linked developer accounts.</p>
              </div>

              <div className="profile-header-card">
                {user.avatar_url ? (
                  <img
                    src={user.avatar_url}
                    alt={`${user.name} avatar`}
                    className="profile-avatar-img"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="profile-avatar" aria-hidden="true">
                    {initials}
                  </div>
                )}
                <div className="profile-info">
                  <h3 className="profile-name">{user.name}</h3>
                  <p className="profile-email">{user.email}</p>
                  <span className="profile-badge">
                    <CheckCircle2 size={12} /> {providerLabel}
                  </span>
                </div>
              </div>

              <div className="profile-meta-grid">
                <div className="meta-item">
                  <span className="meta-label">Member Since</span>
                  <span className="meta-value">
                    {new Date(user.created_at).toLocaleDateString()}
                  </span>
                </div>
                <div className="meta-item">
                  <span className="meta-label">Last Sign-In</span>
                  <span className="meta-value">
                    {user.last_login_at
                      ? new Date(user.last_login_at).toLocaleDateString()
                      : 'Active session'}
                  </span>
                </div>
              </div>

              {successMsg && (
                <div className="auth-success-banner" role="status">
                  <CheckCircle2 size={16} />
                  <span>{successMsg}</span>
                </div>
              )}

              <div className="account-actions-stack">
                <button
                  type="button"
                  className="btn-primary-full"
                  onClick={() => onNavigate('workspace')}
                >
                  <FileCode2 size={16} />
                  <span>Open Code Translation Workspace</span>
                </button>

                <button
                  type="button"
                  className="btn-danger-outline"
                  onClick={handleLogout}
                  disabled={isSubmitting}
                >
                  {isSubmitting ? <Loader2 size={15} className="spin" /> : <LogOut size={15} />}
                  <span>Sign Out</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="auth-form-panel">
              <div className="account-card-header">
                <h2>{activeTab === 'login' ? 'Sign in to MTCB' : 'Create your MTCB account'}</h2>
                <p>
                  {activeTab === 'login'
                    ? 'Access your developer profile or continue seamlessly as a guest.'
                    : 'Register to personalize your MTCB developer workspace and integrations.'}
                </p>
              </div>

              <div className="auth-tab-bar" role="tablist" aria-label="Authentication mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'login'}
                  className={`auth-tab ${activeTab === 'login' ? 'active' : ''}`}
                  onClick={() => {
                    clearOAuthError();
                    onNavigate('login');
                  }}
                >
                  <LogIn size={14} /> Sign In
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'register'}
                  className={`auth-tab ${activeTab === 'register' ? 'active' : ''}`}
                  onClick={() => {
                    clearOAuthError();
                    onNavigate('register');
                  }}
                >
                  <UserPlus size={14} /> Create Account
                </button>
              </div>

              {(errorMsg || oauthError) && (
                <div className="auth-error-banner" role="alert">
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <span>{errorMsg || oauthError}</span>
                </div>
              )}

              {successMsg && (
                <div className="auth-success-banner" role="status">
                  <CheckCircle2 size={16} />
                  <span>{successMsg}</span>
                </div>
              )}

              {/* Continue with Google (Real OAuth 2.0 or honest unconfigured status) */}
              <div className="google-oauth-block">
                <button
                  type="button"
                  className="btn-google-oauth"
                  onClick={handleGoogleContinue}
                  disabled={isSubmitting || isGoogleRedirecting}
                >
                  {isGoogleRedirecting ? (
                    <Loader2 size={17} className="spin" />
                  ) : (
                    <GoogleLogoSvg />
                  )}
                  <span>
                    {isGoogleRedirecting ? 'Redirecting to Google...' : 'Continue with Google'}
                  </span>
                </button>

                {!isGoogleStatusLoading && googleStatus && !googleStatus.configured && (
                  <div className="oauth-status-caption">
                    <Info size={13} />
                    <span>
                      Google OAuth is not configured on this server.{' '}
                      <button
                        type="button"
                        className="inline-link-btn"
                        onClick={() => setShowGoogleSetupInfo((prev) => !prev)}
                      >
                        {showGoogleSetupInfo ? 'Hide setup details' : 'View OAuth setup'}
                      </button>
                    </span>
                  </div>
                )}

                {showGoogleSetupInfo && googleStatus && !googleStatus.configured && (
                  <div className="oauth-setup-box">
                    <div className="oauth-setup-title">Server Google OAuth 2.0 Configuration</div>
                    <p>{googleStatus.message}</p>
                    <div className="oauth-setup-meta">
                      <div>
                        <strong>Required variables:</strong>{' '}
                        <code>{googleStatus.required_env_vars.join(', ')}</code>
                      </div>
                      <div>
                        <strong>Authorized Redirect URI:</strong>{' '}
                        <code>{googleStatus.redirect_uri}</code>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className="auth-divider">
                <span>or continue with email</span>
              </div>

              <form onSubmit={handleSubmit} className="auth-form" noValidate>
                {activeTab === 'register' && (
                  <div className="form-group">
                    <label htmlFor="auth-name">Full Name</label>
                    <div className="input-with-icon">
                      <UserIcon size={15} className="input-lead-icon" />
                      <input
                        id="auth-name"
                        type="text"
                        className="form-input"
                        placeholder="Ada Lovelace"
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        autoComplete="name"
                        required
                      />
                    </div>
                  </div>
                )}

                <div className="form-group">
                  <label htmlFor="auth-email">Email Address</label>
                  <div className="input-with-icon">
                    <Mail size={15} className="input-lead-icon" />
                    <input
                      id="auth-email"
                      type="email"
                      className="form-input"
                      placeholder="developer@example.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      required
                    />
                  </div>
                </div>

                <div className="form-group">
                  <label htmlFor="auth-password">Password</label>
                  <div className="input-with-icon input-with-toggle">
                    <Lock size={15} className="input-lead-icon" />
                    <input
                      id="auth-password"
                      type={showPassword ? 'text' : 'password'}
                      className="form-input"
                      placeholder={activeTab === 'register' ? 'Minimum 8 characters' : 'Enter your password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      autoComplete={activeTab === 'login' ? 'current-password' : 'new-password'}
                      required
                    />
                    <button
                      type="button"
                      className="password-visibility-toggle"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      title={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  className="btn-primary-full"
                  disabled={isSubmitting || isGoogleRedirecting}
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 size={16} className="spin" />
                      <span>{activeTab === 'login' ? 'Signing in...' : 'Creating account...'}</span>
                    </>
                  ) : activeTab === 'login' ? (
                    <>
                      <LogIn size={16} />
                      <span>Sign In</span>
                    </>
                  ) : (
                    <>
                      <UserPlus size={16} />
                      <span>Create Account</span>
                    </>
                  )}
                </button>
              </form>

              <div className="auth-guest-footer">
                <button
                  type="button"
                  className="btn-guest-continue"
                  onClick={() => onNavigate('workspace')}
                >
                  Continue as Guest without signing in
                </button>
              </div>
            </div>
          )}
        </section>

        {/* RIGHT COLUMN: Connect your Developer Accounts (Google + GitHub Coming Soon) */}
        <aside className="developer-accounts-panel" aria-label="Connect your Developer Accounts">
          <div className="auth-surface-card">
            <div className="dev-accounts-header">
              <h3>Connect your Developer Accounts</h3>
              <p>
                Link external developer services to streamline future single-file workflows in MTCB.
              </p>
            </div>

            {/* Google Provider Row */}
            <div className="integration-card integration-card-google">
              <div className="integration-card-top">
                <div className="integration-brand">
                  <span className="integration-logo-badge google">
                    <GoogleLogoSvg />
                  </span>
                  <div>
                    <div className="integration-title-row">
                      <h4>Google Account</h4>
                      {user?.auth_provider?.includes('google') ? (
                        <span className="status-pill connected">Connected</span>
                      ) : googleStatus?.configured ? (
                        <span className="status-pill ready">OAuth 2.0 Ready</span>
                      ) : (
                        <span className="status-pill unconfigured">Setup Required</span>
                      )}
                    </div>
                    <p className="integration-desc">
                      Sign in securely using Google OAuth 2.0 OpenID Connect authentication.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* GitHub Integration — Coming Soon */}
            <div className="integration-card integration-card-github" aria-disabled="true">
              <div className="integration-card-top">
                <div className="integration-brand">
                  <span className="integration-logo-badge github">
                    <GitHubLogoSvg />
                  </span>
                  <div>
                    <div className="integration-title-row">
                      <h4>GitHub Integration</h4>
                      <span className="status-pill coming-soon">
                        <Clock size={11} /> Coming Soon
                      </span>
                    </div>
                    <p className="integration-desc">
                      Connect a repository file in the future, preview it cleanly, and load single files directly into the MTCB editor.
                    </p>
                  </div>
                </div>
              </div>

              <div className="github-actions-disabled">
                <button
                  type="button"
                  className="btn-github-disabled"
                  disabled
                  aria-disabled="true"
                  title="GitHub integration is coming soon"
                >
                  <GitHubLogoSvg />
                  <span>Connect to GitHub</span>
                </button>
                <button
                  type="button"
                  className="btn-github-disabled secondary"
                  disabled
                  aria-disabled="true"
                  title="GitHub import is coming soon"
                >
                  <FileCode2 size={15} />
                  <span>Import Code from GitHub</span>
                </button>
              </div>

              {/* Clean non-functional structural preview for future single-file GitHub import */}
              <div className="github-preview-scaffold" aria-hidden="true">
                <div className="scaffold-label">Planned Single-File Import Preview</div>
                <div className="scaffold-grid">
                  <div className="scaffold-field">
                    <FolderGit2 size={13} />
                    <span>Repository</span>
                    <code>owner/repo</code>
                  </div>
                  <div className="scaffold-field">
                    <GitBranch size={13} />
                    <span>Branch</span>
                    <code>main</code>
                  </div>
                  <div className="scaffold-field full">
                    <FileCode2 size={13} />
                    <span>Source File &rarr; Editor</span>
                    <code>src/example.py</code>
                  </div>
                </div>
              </div>
            </div>

            <div className="auth-privacy-note">
              <Shield size={14} />
              <span>
                Guest mode remains available at all times. API keys for AI providers are never persisted on disk or server.
              </span>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};
