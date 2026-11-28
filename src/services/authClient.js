/**
 * Staff Auth Client Service (Zero-Persistence In-Memory Session)
 * Handles Newsroom Staff authentication:
 * - Email + Password Login & Google Authenticator 2FA
 * - Self-Service Journalist Application (Register)
 * - 5-Minute OTP Verification & Password Reset
 * - Session Management with 30-Minute Inactivity Auto-Logout
 * - Instant token destruction on page refresh, tab close, or logout (in-memory only)
 */

const LEGACY_STORAGE_KEYS = [
  'ps_newsroom_session_token_v1',
  'ps_newsroom_session_role_v1',
  'ps_newsroom_session_name_v1',
  'ps_newsroom_session_email_v1',
  'ps_newsroom_last_activity_v1'
];

// Purge any legacy persisted session keys on startup
try {
  LEGACY_STORAGE_KEYS.forEach((k) => {
    sessionStorage.removeItem(k);
    localStorage.removeItem(k);
  });
} catch (_e) {
  // Storage cleanup catch
}

// 30 Minutes Inactivity Timeout in milliseconds
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;

let memorySession = {
  token: null,
  role: 'visitor',
  name: '',
  email: '',
  lastActivity: 0
};

let watchdogTimerId = null;
let onTimeoutCallback = null;

function wipeMemorySession() {
  memorySession = {
    token: null,
    role: 'visitor',
    name: '',
    email: '',
    lastActivity: 0
  };
}

export function getSessionToken() {
  if (!memorySession.token) return null;
  if (memorySession.lastActivity && Date.now() - memorySession.lastActivity >= INACTIVITY_TIMEOUT_MS) {
    wipeMemorySession();
    return null;
  }
  return memorySession.token;
}

export function getAuthHeaders() {
  const token = getSessionToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function getSessionRole() {
  return getSessionToken() ? (memorySession.role || 'visitor') : 'visitor';
}

export function getSessionStaffName() {
  return getSessionToken() ? (memorySession.name || '') : '';
}

export function getSessionStaffEmail() {
  return getSessionToken() ? (memorySession.email || '') : '';
}

export function setStaffSession(token, role, name, email) {
  memorySession = {
    token: token || null,
    role: role || 'visitor',
    name: name || '',
    email: email || '',
    lastActivity: Date.now()
  };
}

export async function clearStaffSession() {
  const token = memorySession.token;
  wipeMemorySession();
  if (token) {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` }
      });
    } catch (_e) {
      // Offline fallback: in-memory session already destroyed synchronously
    }
  }
}

export function recordUserActivity() {
  if (memorySession.token) {
    memorySession.lastActivity = Date.now();
  }
}

/**
 * Initialize 30-minute inactivity watchdog listeners
 */
export function initInactivityWatchdog(onLogout) {
  onTimeoutCallback = onLogout;

  const activityEvents = ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'];
  const handleUserActivity = () => {
    recordUserActivity();
  };

  activityEvents.forEach(evt => {
    window.addEventListener(evt, handleUserActivity, { passive: true });
  });

  if (watchdogTimerId) clearInterval(watchdogTimerId);
  watchdogTimerId = setInterval(() => {
    if (!memorySession.token) return;

    const elapsed = Date.now() - (memorySession.lastActivity || Date.now());
    if (elapsed >= INACTIVITY_TIMEOUT_MS) {
      console.warn('[Staff Auth Watchdog] 30 minutes of inactivity detected. Auto-logging out.');
      clearStaffSession();
      if (typeof onTimeoutCallback === 'function') {
        onTimeoutCallback('inactivity');
      }
    }
  }, 30000);

  return () => {
    activityEvents.forEach(evt => {
      window.removeEventListener(evt, handleUserActivity);
    });
    if (watchdogTimerId) clearInterval(watchdogTimerId);
  };
}

/**
 * API: Login Staff with Email + Password
 */
export async function loginStaff(email, password) {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });

  const data = await res.json();
  if (res.ok && data.success) {
    if (data.requires2FA) {
      return {
        success: true,
        requires2FA: true,
        tempToken: data.tempToken,
        email: data.email,
        name: data.name,
        role: data.role,
        message: data.message
      };
    }
    setStaffSession(data.token, data.role, data.name, data.email);
    return { success: true, role: data.role, name: data.name, email: data.email, token: data.token };
  }

  return {
    success: false,
    error: data.error || 'Authentication failed.',
    remainingAttempts: data.remainingAttempts,
    locked: data.locked,
    remainingSeconds: data.remainingSeconds,
    status: data.status
  };
}

/**
 * API: Step 1 - Send 5-Minute OTP for Journalist Application (Email Ownership Verification)
 */
export async function sendRegistrationOtp({ name, email, password, phone, role, dob, parentName, parentEmail, parentConsent }) {
  const res = await fetch('/api/auth/register/send-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password, phone, role, dob, parentName, parentEmail, parentConsent })
  });
  return await res.json();
}

/**
 * API: Step 2 - Verify Gmail OTP & Submit Application for Super Admin Approval
 */
export async function verifyAndSubmitRegistration({ name, email, password, phone, role, dob, parentName, parentEmail, parentConsent, otpCode }) {
  const res = await fetch('/api/auth/register/verify-and-submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password, phone, role, dob, parentName, parentEmail, parentConsent, otpCode })
  });
  return await res.json();
}

/**
 * API: Register New Journalist (Application - Legacy/Direct wrapper with OTP)
 */
export async function registerStaff({ name, email, password, phone, role, otpCode }) {
  const res = await fetch('/api/auth/register/verify-and-submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, email, password, phone, role, otpCode })
  });
  return await res.json();
}

/**
 * API: Request 5-Minute OTP for Forgot Password
 */
export async function sendResetOtp(email) {
  const res = await fetch('/api/auth/forgot-password/send-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email })
  });
  return await res.json();
}

/**
 * API: Verify 5-Minute OTP
 */
export async function verifyResetOtp(email, otp) {
  const res = await fetch('/api/auth/forgot-password/verify-otp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, otp })
  });
  return await res.json();
}

/**
 * API: Reset Password with Verified Reset Token
 */
export async function resetPasswordWithToken(email, newPassword, resetToken) {
  const res = await fetch('/api/auth/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, newPassword, resetToken })
  });
  return await res.json();
}

/**
 * API: Step 2 - Verify 6-Digit TOTP or Emergency Recovery Code during Login
 */
export async function verify2faLogin({ tempToken, code, isRecoveryCode = false }) {
  const res = await fetch('/api/auth/2fa/verify-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tempToken, code, isRecoveryCode })
  });

  const data = await res.json();
  if (res.ok && data.success) {
    setStaffSession(data.token, data.role, data.name, data.email);
    return {
      success: true,
      role: data.role,
      name: data.name,
      email: data.email,
      token: data.token,
      usedRecoveryCode: data.usedRecoveryCode,
      remainingRecoveryCodes: data.remainingRecoveryCodes
    };
  }

  return {
    success: false,
    error: data.error || '2FA verification failed.',
    expired: data.expired || false
  };
}

/**
 * API: Get 2FA Status for Logged-In Admin
 */
export async function fetch2faStatus() {
  const token = getSessionToken();
  const res = await fetch('/api/auth/2fa/status', {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  return await res.json();
}

/**
 * API: Initiate 2FA Enrollment (Get Secret, QR SVG & 10 Recovery Codes)
 */
export async function setup2faInitiate() {
  const token = getSessionToken();
  const res = await fetch('/api/auth/2fa/setup', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  return await res.json();
}

/**
 * API: Confirm 2FA Pairing with First 6-Digit TOTP Code
 */
export async function confirm2faSetup(code) {
  const token = getSessionToken();
  const res = await fetch('/api/auth/2fa/confirm-setup', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ code })
  });
  return await res.json();
}
