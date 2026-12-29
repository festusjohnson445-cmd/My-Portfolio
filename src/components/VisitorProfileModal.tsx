import React, { useState, useRef, useEffect } from 'react';
import {
  X,
  Camera,
  Trash2,
  CheckCircle2,
  Key,
  History,
  AlertCircle,
  Copy,
  Check,
  Mail,
  Search,
  UserPlus,
  Loader2,
} from 'lucide-react';
import { compressAvatarToWebP } from '../utils/profileState';
import {
  uploadVisitorAvatarToSupabaseBucket,
  saveVisitorProfileToSupabase,
  lookupVisitorAccountsByEmail,
  normalizeVisitorEmail,
  supabase,
  type VisitorEmailAccountRecord,
} from '../utils/supabase';

export interface VisitorMessagingProfile {
  name: string;
  email?: string;
  avatarUrl?: string;
  roleOrCompany?: string;
  avatarColor?: string;
}

const MAX_ACCOUNTS_PER_EMAIL = 3;

interface VisitorProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentProfile: VisitorMessagingProfile;
  onSave: (updated: VisitorMessagingProfile, accessKey: string, isNewAccount?: boolean) => void;
  onRestoreSession?: (targetId: string) => Promise<boolean>;
  visitorId?: string;
  isMandatory?: boolean;
  isLoggedIn?: boolean;
  initialTab?: 'create' | 'restore';
}

const PRESET_COLORS = [
  'bg-slate-700',
  'bg-cyan-800',
  'bg-emerald-700',
  'bg-indigo-700',
  'bg-rose-700',
  'bg-amber-700',
  'bg-teal-700',
];

function isValidEmailFormat(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

export const VisitorProfileModal: React.FC<VisitorProfileModalProps> = ({
  isOpen,
  onClose,
  currentProfile,
  onSave,
  onRestoreSession,
  visitorId,
  isLoggedIn = false,
  initialTab = 'create',
}) => {
  const [activeTab, setActiveTab] = useState<'create' | 'restore'>(initialTab);
  const [mode, setMode] = useState<'edit' | 'new'>(isLoggedIn ? 'edit' : 'new');

  // Account form state
  const [name, setName] = useState(currentProfile.name || '');
  const [email, setEmail] = useState(currentProfile.email || '');
  const [role, setRole] = useState(currentProfile.roleOrCompany || '');
  const [avatarUrl, setAvatarUrl] = useState(currentProfile.avatarUrl || '');
  const [avatarColor, setAvatarColor] = useState(currentProfile.avatarColor || 'bg-slate-700');
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Restore session state (by ID or Email lookup)
  const [enteredKey, setEnteredKey] = useState('');
  const [lookupEmail, setLookupEmail] = useState('');
  const [foundAccounts, setFoundAccounts] = useState<VisitorEmailAccountRecord[]>([]);
  const [emailSearched, setEmailSearched] = useState(false);
  const [isSearchingEmail, setIsSearchingEmail] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Copy helper inside modal
  const [copiedKey, setCopiedKey] = useState(false);

  const activeVisitorId = visitorId || '';

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      const startInEdit = Boolean(isLoggedIn && visitorId);
      setMode(startInEdit ? 'edit' : 'new');
      setName(startInEdit && currentProfile.name !== 'Visitor' ? currentProfile.name || '' : '');
      setEmail(startInEdit ? currentProfile.email || '' : '');
      setRole(startInEdit ? currentProfile.roleOrCompany || '' : '');
      setAvatarUrl(startInEdit ? currentProfile.avatarUrl || '' : '');
      setAvatarColor(startInEdit ? currentProfile.avatarColor || 'bg-slate-700' : 'bg-slate-700');
      setRestoreError(null);
      setEnteredKey('');
      setLookupEmail('');
      setFoundAccounts([]);
      setEmailSearched(false);
    }
  }, [isOpen, currentProfile, isLoggedIn, visitorId, initialTab]);

  if (!isOpen) return null;

  const switchMode = (nextMode: 'edit' | 'new') => {
    setMode(nextMode);
    setRestoreError(null);
    if (nextMode === 'new') {
      setName('');
      setEmail('');
      setRole('');
      setAvatarUrl('');
      setAvatarColor('bg-slate-700');
    } else {
      setName(currentProfile.name !== 'Visitor' ? currentProfile.name || '' : '');
      setEmail(currentProfile.email || '');
      setRole(currentProfile.roleOrCompany || '');
      setAvatarUrl(currentProfile.avatarUrl || '');
      setAvatarColor(currentProfile.avatarColor || 'bg-slate-700');
    }
  };

  const handleImageChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsUploading(true);
    try {
      const compressed = await compressAvatarToWebP(file, 400, 0.8);
      const uploadId = activeVisitorId || `temp_${Date.now()}`;
      const uploadRes = await uploadVisitorAvatarToSupabaseBucket(compressed.dataUrl, uploadId);
      if (uploadRes && uploadRes.publicUrl) {
        setAvatarUrl(uploadRes.publicUrl);
      } else {
        setAvatarUrl(compressed.dataUrl);
      }
    } catch (err) {
      console.warn('Avatar upload failed:', err);
    } finally {
      setIsUploading(false);
    }
  };

  const handleRemoveAvatar = () => {
    setAvatarUrl('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleLookupByEmail = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleanEmail = normalizeVisitorEmail(lookupEmail);
    if (!cleanEmail || !isValidEmailFormat(cleanEmail)) {
      setRestoreError('Please enter a valid email address to find your account ID(s).');
      return;
    }

    setIsSearchingEmail(true);
    setRestoreError(null);
    setEmailSearched(false);
    try {
      const matches = await lookupVisitorAccountsByEmail(cleanEmail);
      setFoundAccounts(matches);
      setEmailSearched(true);
      if (matches.length === 0) {
        setRestoreError(
          `No existing chat accounts found for "${cleanEmail}". You can create a new account with this email.`
        );
      }
    } catch (err: any) {
      setRestoreError(err?.message || 'Unable to look up email right now.');
    } finally {
      setIsSearchingEmail(false);
    }
  };

  const handleRestoreTarget = async (targetId: string) => {
    const keyToSearch = targetId.trim();
    if (!keyToSearch) {
      setRestoreError('Please enter your Login ID.');
      return;
    }

    setIsSubmitting(true);
    setRestoreError(null);
    try {
      if (onRestoreSession) {
        const success = await onRestoreSession(keyToSearch);
        if (success) {
          onClose();
          return;
        }
        setRestoreError(`No session found matching "${keyToSearch}". Verify the ID or look up by email.`);
        return;
      }

      const { data, error } = await supabase
        .from('visitor_profiles')
        .select('*')
        .eq('visitor_id', keyToSearch)
        .maybeSingle();

      if (error) throw error;
      if (!data) {
        setRestoreError('Login ID not found. Please verify your ID or create a new account.');
        return;
      }

      const restoredProfile: VisitorMessagingProfile = {
        name: data.display_name || data.name || 'Visitor',
        email: data.email || '',
        roleOrCompany: data.role_subject || data.role_or_company || '',
        avatarUrl: data.avatar_url || '',
        avatarColor: data.avatar_color || 'bg-slate-700',
      };

      const restoredConvId = keyToSearch.startsWith('conv_') ? keyToSearch : `conv_${keyToSearch}`;
      localStorage.setItem('visitor_id', keyToSearch);
      localStorage.setItem('conversation_id', restoredConvId);
      localStorage.setItem('fesline_current_conversation_id', restoredConvId);
      localStorage.setItem(`fesline_inchat_auth_${keyToSearch}`, '1');
      localStorage.setItem('display_name', restoredProfile.name);
      localStorage.setItem('visitor_email', restoredProfile.email || '');
      localStorage.setItem('visitor_profile', JSON.stringify(restoredProfile));
      localStorage.setItem('fesline_visitor_messaging_profile', JSON.stringify(restoredProfile));
      localStorage.setItem('fesline_visitor_access_key', keyToSearch);
      localStorage.setItem('fesline_current_visitor_id', keyToSearch);

      onSave(restoredProfile, keyToSearch, false);
      onClose();
    } catch (err: any) {
      setRestoreError(err?.message || 'Error occurred while restoring account.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Submit Create New Account or Edit Existing Account
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const displayName = name.trim();
    const normalizedEmail = normalizeVisitorEmail(email);
    const roleSubject = role.trim();

    if (!displayName) {
      setRestoreError('Please enter your display name.');
      return;
    }

    const isCreatingNew = mode === 'new' || !isLoggedIn || !activeVisitorId;

    if (isCreatingNew && (!normalizedEmail || !isValidEmailFormat(normalizedEmail))) {
      setRestoreError('Please enter a valid email address to create your chat account.');
      return;
    }
    if (!isCreatingNew && normalizedEmail && !isValidEmailFormat(normalizedEmail)) {
      setRestoreError('Please enter a valid email address.');
      return;
    }

    setIsSubmitting(true);
    setRestoreError(null);

    try {
      // Enforce maximum 3 accounts per email when creating a NEW chat account
      if (isCreatingNew) {
        const existingForEmail = await lookupVisitorAccountsByEmail(normalizedEmail);
        if (existingForEmail.length >= MAX_ACCOUNTS_PER_EMAIL) {
          setFoundAccounts(existingForEmail);
          setLookupEmail(normalizedEmail);
          setEmailSearched(true);
          setActiveTab('restore');
          setRestoreError(
            `This email already has the maximum of ${MAX_ACCOUNTS_PER_EMAIL} accounts. Please restore one of your existing accounts below.`
          );
          return;
        }
      }

      const uuid =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      const accessKey = isCreatingNew ? `visitor_${uuid}` : activeVisitorId;
      const convId = `conv_${accessKey}`;

      const updatedProfile: VisitorMessagingProfile = {
        name: displayName,
        email: normalizedEmail || currentProfile.email || '',
        roleOrCompany: roleSubject || undefined,
        avatarUrl: avatarUrl || undefined,
        avatarColor,
      };

      localStorage.setItem('visitor_id', accessKey);
      localStorage.setItem('conversation_id', convId);
      localStorage.setItem('fesline_current_conversation_id', convId);
      localStorage.setItem(`fesline_inchat_auth_${accessKey}`, '1');
      localStorage.setItem('display_name', displayName);
      localStorage.setItem('visitor_email', updatedProfile.email || '');
      localStorage.setItem('avatar_url', avatarUrl || '');
      localStorage.setItem('role_subject', roleSubject);
      localStorage.setItem('visitor_profile', JSON.stringify(updatedProfile));
      localStorage.setItem('fesline_visitor_messaging_profile', JSON.stringify(updatedProfile));
      localStorage.setItem('fesline_visitor_access_key', accessKey);
      localStorage.setItem('fesline_current_visitor_id', accessKey);

      try {
        await saveVisitorProfileToSupabase({
          visitor_id: accessKey,
          display_name: displayName,
          role_subject: roleSubject || 'Visitor Direct Chat',
          avatar_url: avatarUrl || '',
          avatar_color: avatarColor,
          email: updatedProfile.email || undefined,
        });
      } catch (dbErr) {
        console.error('[Supabase Visitor Profile Save Error]:', dbErr);
      }

      onSave(updatedProfile, accessKey, isCreatingNew);
      onClose();
    } catch (err: any) {
      setRestoreError(err?.message || 'Failed to save chat account.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const displayName = name.trim() || 'User';
  const initialLetter = displayName.charAt(0).toUpperCase();

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-950/65 backdrop-blur-xs animate-fade-in font-sans">
      <div className="bg-white rounded-xl shadow-xl border border-slate-200 max-w-md w-full p-4 sm:p-5 relative max-h-[90vh] overflow-y-auto">
        {/* Close Button */}
        <button
          type="button"
          onClick={onClose}
          className="absolute right-3.5 top-3.5 p-1 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-500 transition-colors cursor-pointer"
          title="Close"
          aria-label="Close"
        >
          <X className="w-3.5 h-3.5" />
        </button>

        {/* Modal Header */}
        <div className="flex items-center gap-2.5 mb-3 pb-2.5 border-b border-slate-100">
          <div className="w-8 h-8 rounded-lg bg-[#243346] text-white flex items-center justify-center shadow-xs shrink-0">
            <Key className="w-4 h-4 text-cyan-300" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-slate-900 truncate">
              {activeTab === 'restore' ? 'Sign In / Restore Account' : mode === 'edit' ? 'Edit Profile' : 'Create Chat Account'}
            </h3>
            <p className="text-[10.5px] text-slate-500 truncate">
              {activeTab === 'restore'
                ? 'Restore by Login ID or find accounts using your email'
                : 'Use your email to keep up to 3 recoverable chat accounts'}
            </p>
          </div>
        </div>

        {/* Active Key Display (ONLY after visitor has logged in) */}
        {isLoggedIn && activeVisitorId && (
          <div className="mb-3 p-2 rounded-lg bg-slate-50 border border-slate-200 text-[10px] flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <Key className="w-3 h-3 text-cyan-700 shrink-0" />
              <span className="font-semibold text-slate-500 whitespace-nowrap">Active ID:</span>
              <span className="px-1.5 py-0.5 rounded bg-cyan-50 border border-cyan-200 text-cyan-900 font-mono font-bold text-[10px] truncate max-w-[180px]">
                {activeVisitorId}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(activeVisitorId);
                setCopiedKey(true);
                setTimeout(() => setCopiedKey(false), 2000);
              }}
              className="p-1 rounded bg-white hover:bg-slate-100 border border-slate-200 text-slate-600 cursor-pointer shrink-0"
              title="Copy Login ID"
            >
              {copiedKey ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
            </button>
          </div>
        )}

        {/* Primary Tab Navigation */}
        <div className="flex rounded-md bg-slate-100 p-0.5 mb-3.5 text-[11px]">
          <button
            type="button"
            onClick={() => {
              setActiveTab('create');
              setRestoreError(null);
            }}
            className={`flex-1 py-1.5 rounded font-semibold transition-all cursor-pointer ${
              activeTab === 'create'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-500 hover:text-slate-950'
            }`}
          >
            {isLoggedIn ? 'Profile / New Account' : 'Create Account'}
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab('restore');
              setRestoreError(null);
            }}
            className={`flex-1 py-1.5 rounded font-semibold transition-all cursor-pointer ${
              activeTab === 'restore'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-500 hover:text-slate-950'
            }`}
          >
            Sign In / Restore
          </button>
        </div>

        {/* Mode switch when already logged in */}
        {activeTab === 'create' && isLoggedIn && activeVisitorId && (
          <div className="flex items-center gap-1.5 mb-3 text-[10.5px]">
            <button
              type="button"
              onClick={() => switchMode('edit')}
              className={`flex-1 py-1 px-2 rounded border font-semibold cursor-pointer transition-colors ${
                mode === 'edit'
                  ? 'border-cyan-800 bg-cyan-50 text-cyan-950'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              Update Current Profile
            </button>
            <button
              type="button"
              onClick={() => switchMode('new')}
              className={`flex-1 py-1 px-2 rounded border font-semibold cursor-pointer transition-colors inline-flex items-center justify-center gap-1 ${
                mode === 'new'
                  ? 'border-cyan-800 bg-cyan-50 text-cyan-950'
                  : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
              }`}
            >
              <UserPlus className="w-3 h-3" />
              <span>Start New Account</span>
            </button>
          </div>
        )}

        {/* Error Alert */}
        {restoreError && (
          <div className="mb-3 p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] flex items-start gap-1.5">
            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="font-semibold leading-snug">{restoreError}</span>
          </div>
        )}

        {/* TAB 1: CREATE NEW ACCOUNT / UPDATE PROFILE */}
        {activeTab === 'create' && (
          <form onSubmit={handleSubmit} className="space-y-3 text-[11px]">
            {/* Avatar picker */}
            <div className="flex flex-col items-center justify-center p-2 bg-slate-50 rounded-lg border border-slate-200">
              <div className="relative mb-2 shrink-0">
                <div className="w-14 h-14 rounded-full overflow-hidden border border-slate-200 shadow-xs bg-slate-200 flex items-center justify-center">
                  {avatarUrl ? (
                    <img src={avatarUrl} alt={displayName} className="w-full h-full object-cover" />
                  ) : (
                    <div
                      className={`w-full h-full ${avatarColor} text-white font-bold text-lg flex items-center justify-center`}
                    >
                      {initialLetter}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="absolute bottom-0 right-0 p-1 rounded-full bg-[#243346] hover:bg-[#1a2533] text-white shadow-md cursor-pointer border border-white"
                  title="Upload photo"
                >
                  <Camera className="w-2.5 h-2.5" />
                </button>
              </div>
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleImageChange}
                accept="image/*"
                className="hidden"
              />
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploading}
                  className="px-2 py-1 rounded bg-[#243346] hover:bg-[#1a2533] text-white font-semibold text-[10px] cursor-pointer"
                >
                  {isUploading ? 'Uploading...' : 'Upload Photo'}
                </button>
                {avatarUrl && (
                  <button
                    type="button"
                    onClick={handleRemoveAvatar}
                    className="p-1 rounded border border-slate-300 hover:bg-rose-50 text-slate-500 hover:text-rose-600 cursor-pointer"
                    title="Remove Photo"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                )}
              </div>
              {!avatarUrl && (
                <div className="mt-2 flex items-center gap-1">
                  <span className="text-[9.5px] text-slate-400 font-medium">Color:</span>
                  {PRESET_COLORS.map((col) => (
                    <button
                      key={col}
                      type="button"
                      onClick={() => setAvatarColor(col)}
                      className={`w-3 h-3 rounded-full ${col} transition-all cursor-pointer ${
                        avatarColor === col ? 'ring-1 ring-offset-1 ring-slate-900 scale-110' : 'hover:scale-105'
                      }`}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* Name */}
            <div>
              <label className="block font-bold text-slate-700 mb-0.5">
                Display Name <span className="text-rose-500">*</span>
              </label>
              <input
                type="text"
                required
                placeholder="Enter your name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 text-slate-900 focus:outline-none focus:ring-1 focus:ring-[#243346] text-[11px]"
              />
            </div>

            {/* Email (required for new account, max 3 accounts per email) */}
            <div>
              <label className="block font-bold text-slate-700 mb-0.5">
                Email Address {mode === 'new' && <span className="text-rose-500">*</span>}
              </label>
              <div className="relative">
                <Mail className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  type="email"
                  required={mode === 'new'}
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full pl-8 pr-2.5 py-1.5 rounded border border-slate-300 text-slate-900 focus:outline-none focus:ring-1 focus:ring-[#243346] text-[11px]"
                />
              </div>
              <p className="text-[9.5px] text-slate-500 mt-0.5">
                Used to recover your Login ID if forgotten (up to {MAX_ACCOUNTS_PER_EMAIL} accounts per email).
              </p>
            </div>

            {/* Role / Subject */}
            <div>
              <label className="block font-bold text-slate-700 mb-0.5">
                Role / Subject <span className="text-slate-400 font-normal">(Optional)</span>
              </label>
              <input
                type="text"
                placeholder="e.g. Project Inquiry, Recruiter"
                value={role}
                onChange={(e) => setRole(e.target.value)}
                className="w-full px-2.5 py-1.5 rounded border border-slate-300 text-slate-900 focus:outline-none focus:ring-1 focus:ring-[#243346] text-[11px]"
              />
            </div>

            {/* Actions */}
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={onClose}
                className="px-3 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting || isUploading}
                className="px-3.5 py-1.5 rounded bg-[#243346] hover:bg-[#1a2533] text-white font-bold cursor-pointer flex items-center gap-1.5 shadow-xs transition-all disabled:opacity-60"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Saving...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5 text-cyan-300" />
                    <span>{mode === 'edit' ? 'Save Changes' : 'Create Account & Start Chat'}</span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}

        {/* TAB 2: SIGN IN / RESTORE (BY LOGIN ID OR EMAIL LOOKUP) */}
        {activeTab === 'restore' && (
          <div className="space-y-4 text-[11px]">
            {/* Option A: Lookup by Email */}
            <form onSubmit={handleLookupByEmail} className="p-3 bg-slate-50 rounded-lg border border-slate-200 space-y-2">
              <div className="font-bold text-slate-800 flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-cyan-700" />
                <span>Forgot your Login ID? Find by Email</span>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="email"
                  placeholder="Enter your email address"
                  value={lookupEmail}
                  onChange={(e) => setLookupEmail(e.target.value)}
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded border border-slate-300 bg-white text-slate-900 focus:outline-none focus:ring-1 focus:ring-cyan-700 text-[11px]"
                />
                <button
                  type="submit"
                  disabled={isSearchingEmail}
                  className="px-2.5 py-1.5 rounded bg-cyan-800 hover:bg-cyan-900 text-white font-semibold cursor-pointer shrink-0 inline-flex items-center gap-1 disabled:opacity-60"
                >
                  {isSearchingEmail ? <Loader2 className="w-3 h-3 animate-spin" /> : <Search className="w-3 h-3" />}
                  <span>Find</span>
                </button>
              </div>

              {/* Matching Accounts List */}
              {emailSearched && foundAccounts.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-[10px] font-semibold text-slate-600">
                    Found {foundAccounts.length} of {MAX_ACCOUNTS_PER_EMAIL} allowed account{foundAccounts.length === 1 ? '' : 's'}:
                  </p>
                  {foundAccounts.map((acc) => (
                    <div
                      key={acc.visitor_id}
                      className="flex items-center justify-between gap-2 p-2 rounded-md bg-white border border-slate-200"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-bold text-slate-900 truncate">{acc.display_name}</p>
                        <p className="text-[9.5px] font-mono text-cyan-800 truncate">{acc.visitor_id}</p>
                      </div>
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => handleRestoreTarget(acc.visitor_id)}
                        className="px-2.5 py-1 rounded bg-[#243346] hover:bg-[#1a2533] text-white text-[10px] font-bold cursor-pointer shrink-0"
                      >
                        Restore
                      </button>
                    </div>
                  ))}
                  {foundAccounts.length < MAX_ACCOUNTS_PER_EMAIL && (
                    <button
                      type="button"
                      onClick={() => {
                        setEmail(lookupEmail);
                        setMode('new');
                        setActiveTab('create');
                        setRestoreError(null);
                      }}
                      className="text-[10px] text-cyan-800 hover:underline font-semibold cursor-pointer pt-0.5"
                    >
                      + Create a new chat account with this email ({foundAccounts.length}/{MAX_ACCOUNTS_PER_EMAIL} used)
                    </button>
                  )}
                </div>
              )}
            </form>

            {/* Option B: Direct Restore by Login ID */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleRestoreTarget(enteredKey);
              }}
              className="space-y-2.5 pt-1"
            >
              <div className="font-bold text-slate-800 flex items-center gap-1.5">
                <History className="w-3.5 h-3.5 text-cyan-700" />
                <span>Restore Directly with Login ID</span>
              </div>
              <input
                type="text"
                placeholder="e.g. visitor_9b1deb4d..."
                value={enteredKey}
                onChange={(e) => setEnteredKey(e.target.value)}
                className="w-full px-3 py-1.5 rounded border border-slate-300 text-slate-900 focus:outline-none focus:ring-1 focus:ring-[#243346] text-[11px] font-mono font-semibold"
              />
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || !enteredKey.trim()}
                  className="px-3.5 py-1.5 rounded bg-[#243346] hover:bg-[#1a2533] text-white font-bold cursor-pointer flex items-center gap-1 shadow-xs disabled:opacity-60"
                >
                  {isSubmitting ? 'Restoring...' : 'Restore Account'}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </div>
  );
};
