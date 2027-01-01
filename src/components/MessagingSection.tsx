import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import {
  Send,
  Mail,
  CheckCircle2,
  Smile,
  Paperclip,
  Search,
  Edit2,
  Plus,
  ArrowLeft,
  ArrowDown,
  X,
  FileText,
  Image as ImageIcon,
  Sliders,
  Star,
  Trash2,
  RotateCcw,
  Download,
  Eye,
  Mic,
  User,
  History,
  Copy,
  Check,
  MessageSquare,
  Loader2,
  AlertTriangle,
  CornerUpLeft
} from 'lucide-react';
import {
  useProfileSync,
  compressImage
} from '../utils/profileState';
import {
  deleteConversationFromFirestore,
  deleteDirectInquiryFromFirestore,
} from '../utils/firebase';
import {
  subscribeToSupabaseRealtimeChat,
  broadcastSupabaseChatMessage,
  saveMessageAndConversationToSupabase,
  fetchConversationsJoinedFromSupabase,
  fetchVisitorProfileFromSupabase,
  saveVisitorProfileToSupabase,
  subscribeToSupabaseMessagesRealtime,
  generateDeterministicConversationId,
  getOrFetchOwnerId,
  ensureValidUuid,
  supabase,
  uploadChatFileToMaterialsBucket,
  updateMessageInSupabase,
  markConversationMessagesAsSeenInSupabase,
  deleteConversationFromSupabase,
  resilientSupabaseUpsert,
  getAuthenticatedBearerHeaders,
} from '../utils/supabase';
import { VoiceNotePlayer, VoiceNoteData } from './VoiceNotePlayer';
import { VisitorProfileModal, VisitorMessagingProfile } from './VisitorProfileModal';
import { formatDuration, serializeMessagePayload, parseMessagePayload, safeDataUrlToBlobUrl, UniversalAudioRecorder, MessageReplyRef } from '../utils/audioUtils';
import {
  shouldRouteToR2,
  isVideoFile,
  uploadFileDirectToR2,
  cleanupOrphanedR2Object,
  recordR2MediaObjectInSupabase,
  type R2UploadResult,
} from '../utils/r2Upload';
import { PrivateChatR2Attachment } from './PrivateChatR2Attachment';

export interface ChatAttachment {
  id: string;
  name: string;
  size: string;
  type: 'image' | 'video' | 'pdf' | 'cad' | 'doc' | 'audio' | 'voice';
  url?: string;
  duration?: number;
  storage_provider?: 'cloudflare_r2' | 'supabase';
  bucket_name?: string;
  bucket_key?: string;
  mime_type?: string;
  size_bytes?: number;
  visibility?: 'public' | 'private';
  owner_id?: string | null;
  upload_status?: string;
  r2AccessToken?: string | null;
}

export interface ChatMessage {
  id: string;
  sender: 'visitor' | 'festus';
  sender_id?: string;
  receiver_id?: string;
  conversation_id?: string;
  content?: string;
  text: string;
  timestamp: string;
  status: 'seen' | 'unseen';
  attachments?: ChatAttachment[];
  voiceNote?: VoiceNoteData;
  created_at?: string;
  is_edited?: boolean;
  edited_at?: string;
  replyTo?: MessageReplyRef;
}

export interface Conversation {
  id: string;
  visitorId?: string;
  defaultLabel: string; // e.g. "Messenger 1"
  customName?: string;  // e.g. "Lead Recruiter (Hardware Engineering)"
  visitorName?: string; // Visitor's custom display name
  roleOrCompany?: string;
  avatarColor?: string;
  avatarUrl?: string;   // Visitor's custom uploaded picture
  lastMessage?: string;
  lastTimestamp?: string;
  lastMessageAtIso?: string;
  unread: boolean;
  important?: boolean;  // Star / Important flag
  messages: ChatMessage[];
}

const getConvSortMs = (c?: Conversation | null): number => {
  if (!c) return 0;
  if (c.lastMessageAtIso) {
    const parsed = Date.parse(c.lastMessageAtIso);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const lastMsg = c.messages && c.messages.length > 0 ? c.messages[c.messages.length - 1] : undefined;
  if (lastMsg?.created_at) {
    const parsed = Date.parse(lastMsg.created_at);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (c.lastTimestamp) {
    const parsed = Date.parse(c.lastTimestamp);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
};

const STORAGE_KEY_CHATS = 'fesline_whatsapp_conversations';
const STORAGE_KEY_VISITOR_ID = 'fesline_current_visitor_id';
const STORAGE_KEY_VISITOR_PROFILE = 'fesline_visitor_messaging_profile';

const getInitialVisitorProfile = (): VisitorMessagingProfile => {
  try {
    const savedName = localStorage.getItem('display_name');
    const saved = localStorage.getItem(STORAGE_KEY_VISITOR_PROFILE) || localStorage.getItem('visitor_profile');
    if (saved) {
      const p = JSON.parse(saved);
      if (p && typeof p === 'object') {
        return {
          name: savedName || (typeof p.name === 'string' ? p.name : 'Visitor'),
          roleOrCompany: p.roleOrCompany || 'Visitor Direct Chat',
          avatarUrl: p.avatarUrl || '',
          avatarColor: p.avatarColor || 'bg-slate-700',
        };
      }
    }
    if (savedName) {
      return {
        name: savedName,
        roleOrCompany: 'Visitor Direct Chat',
        avatarUrl: '',
        avatarColor: 'bg-slate-700',
      };
    }
  } catch {}
  return {
    name: 'Visitor',
    roleOrCompany: 'Visitor Direct Chat',
    avatarUrl: '',
    avatarColor: 'bg-slate-700',
  };
};

// Topic suggestions requested
const TOPIC_SUGGESTIONS = [
  'Full-time Role',
  'CAD design',
  'Web Dev',
  'Analysis',
  'Training',
  'Enquiry',
  'Schedule Interview',
  'FEA consulting',
  'CAD tolerance review',
  'Animation',
  'Graphics'
];

const DEFAULT_CONVERSATIONS: Conversation[] = [];

// Helper to fetch chats from server (joins Express backend on localhost and Supabase database)
async function fetchChatsFromServerHelper(deletedSet?: Set<string>): Promise<Conversation[] | null> {
  let apiConvs: Conversation[] = [];
  try {
    const isLocalDev = typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
    if (isLocalDev) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 800);
      const res = await fetch('/api/chats', { signal: controller.signal }).catch(() => null);
      clearTimeout(timeoutId);
      if (res && res.ok) {
        const json = await res.json().catch(() => null);
        if (json && json.success && Array.isArray(json.conversations)) {
          if (Array.isArray(json.deletedIds) && deletedSet) {
            json.deletedIds.forEach((id: string) => deletedSet.add(id));
            try {
              localStorage.setItem('fesline_deleted_conv_ids', JSON.stringify(Array.from(deletedSet)));
            } catch {}
          }
          apiConvs = json.conversations;
        }
      }
    }
  } catch (err) {
    console.warn('Notice on local chats check:', err);
  }

  let supabaseConvs: Conversation[] = [];
  try {
    supabaseConvs = await fetchConversationsJoinedFromSupabase();
  } catch (err) {
    console.warn('Failed to fetch joined chats from Supabase:', err);
  }

  if (apiConvs.length === 0 && supabaseConvs.length === 0) {
    return null;
  }

  const map = new Map<string, Conversation>();

  for (const c of apiConvs) {
    if (c && c.id && (!deletedSet || !deletedSet.has(c.id))) {
      map.set(c.id, c);
    }
  }

  for (const sc of supabaseConvs) {
    if (sc && sc.id && (!deletedSet || !deletedSet.has(sc.id))) {
      const existing = map.get(sc.id);
      if (!existing) {
        map.set(sc.id, sc);
      } else {
        const existingMsgs = existing.messages || [];
        const scMsgs = sc.messages || [];
        const msgMap = new Map<string, ChatMessage>();
        for (const m of existingMsgs) {
          if (m && m.id) msgMap.set(m.id, m);
        }
        for (const m of scMsgs) {
          if (m && m.id) msgMap.set(m.id, m);
        }
        const mergedMsgs = Array.from(msgMap.values());

        map.set(sc.id, {
          ...existing,
          ...sc,
          visitorName: sc.visitorName || existing.visitorName || existing.customName || 'Visitor',
          customName: sc.customName || existing.customName || sc.visitorName || 'Visitor',
          avatarUrl: sc.avatarUrl || existing.avatarUrl || '',
          avatarColor: sc.avatarColor || existing.avatarColor || 'bg-slate-700',
          roleOrCompany: sc.roleOrCompany || existing.roleOrCompany || 'Visitor Direct Chat',
          unread: sc.unread || existing.unread,
          lastMessage: sc.lastMessage || existing.lastMessage,
          lastTimestamp: sc.lastTimestamp || existing.lastTimestamp,
          messages: mergedMsgs,
        });
      }
    }
  }

  return Array.from(map.values());
}

// Helper to get stored visitor_id from localStorage (lazy creation - never generates on page load)
const getStoredVisitorId = (): string => {
  try {
    return localStorage.getItem('visitor_id') || localStorage.getItem(STORAGE_KEY_VISITOR_ID) || '';
  } catch {
    return '';
  }
};

// Helper to get stored single-thread conversation_id ('conv_' + visitor_id)
const getStoredConversationId = (vId?: string): string => {
  try {
    const v = vId || getStoredVisitorId();
    if (v) return `conv_${v}`;
    return localStorage.getItem('conversation_id') || '';
  } catch {
    return '';
  }
};

// Helper to generate RFC4122 v4 compliant UUID for message IDs to satisfy Supabase uuid type constraint
const generateMessageId = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return ensureValidUuid(`msg-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`);
};

interface MessagingSectionProps {
  onBack?: () => void;
  isActive?: boolean;
}

export const MessagingSection: React.FC<MessagingSectionProps> = ({ onBack, isActive = true }) => {
  const { avatar: profileAvatar, bio, isOwner, setOwner, ownerUid } = useProfileSync();
  const profileName = bio.fullName || 'Festus, Olorunsogo Johnson';
  const profileEmail = bio.email || 'festusjohnson028@gmail.com';

  // Master persistent multi-chat database (strictly isolated between owner panel and visitor sessions)
  const [conversations, setConversations] = useState<Conversation[]>(() => {
    try {
      if (isOwner) {
        const saved = localStorage.getItem(STORAGE_KEY_CHATS);
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed)) {
            const deletedRaw = localStorage.getItem('fesline_deleted_conv_ids');
            const deletedSet = new Set<string>(deletedRaw ? JSON.parse(deletedRaw) : []);
            return parsed.filter((c: any) => c && c.id && !deletedSet.has(c.id));
          }
        }
      } else {
        // Strict Session & Identity Isolation with Page Reload Preservation
        // For existing visitors who have a stored visitor_id on this device: preserve their active chat session
        // For new visitors with no stored visitor_id: initialize as clean, empty state
        const vId = getStoredVisitorId();
        if (vId) {
          const scopedChat = localStorage.getItem(`fesline_visitor_chat_${vId}`);
          if (scopedChat) {
            const parsed = JSON.parse(scopedChat);
            if (Array.isArray(parsed) && parsed.length > 0) return parsed;
          }
        }
      }
    } catch {}
    return DEFAULT_CONVERSATIONS;
  });

  // For visitor: messaging profile state (picture, name, role)
  const [visitorProfile, setVisitorProfile] = useState<VisitorMessagingProfile>(getInitialVisitorProfile);
  const [isVisitorProfileModalOpen, setIsVisitorProfileModalOpen] = useState(false);
  const [visitorModalInitialTab, setVisitorModalInitialTab] = useState<'create' | 'restore'>('create');
  const [isLoginRequiredPopupOpen, setIsLoginRequiredPopupOpen] = useState(false);

  // Lazy Visitor ID & Conversation State (Only populated after visitor logs in or restores an account)
  const [visitorId, setVisitorId] = useState<string>(() => getStoredVisitorId());
  const [conversationId, setConversationId] = useState<string>(() => getStoredConversationId());
  const [resolvedOwnerId, setResolvedOwnerId] = useState<string>(() => ownerUid || localStorage.getItem('fesline_owner_supabase_uid') || 'a5eb7797-7da2-41ff-9547-3975af3958b7');
  const myDeterministicConvId = useMemo(() => conversationId || (visitorId ? `conv_${visitorId}` : ''), [conversationId, visitorId]);

  // Explicit per-visitor InChat authentication tracking
  const getStoredInChatAuth = (vId: string): boolean => {
    if (!vId || typeof localStorage === 'undefined') return false;
    try {
      return localStorage.getItem(`fesline_inchat_auth_${vId}`) === '1';
    } catch {
      return false;
    }
  };
  const [hasInChatAuth, setHasInChatAuth] = useState<boolean>(() => getStoredInChatAuth(getStoredVisitorId()));

  // Login tooltip on send button when unauthenticated visitor tries to send
  const [loginTooltipVisible, setLoginTooltipVisible] = useState(false);

  // True ONLY once the specific visitor has explicitly logged in or restored an account
  const isVisitorLoggedIn = Boolean(
    visitorId && hasInChatAuth
  );

  useEffect(() => {
    getOrFetchOwnerId().then((uid) => {
      if (uid) setResolvedOwnerId(uid);
    }).catch(err => console.error('[Supabase Owner Fetch Error]:', err));
  }, [ownerUid]);

  // Initial useEffect hook on component mount:
  // Requirement 4 & 5: Strict Session Isolation & Reliable State Synchronization
  // 3. TWO-WAY DELIVERY & PAGE RELOAD PRESERVATION:
  // On component mount (useEffect), automatically fetch the complete message history
  // directly from Supabase for the active conversation_id ordered by created_at ASC.
  useEffect(() => {
    if (isOwner) return;

    const savedVId = localStorage.getItem('visitor_id') || localStorage.getItem(STORAGE_KEY_VISITOR_ID) || localStorage.getItem('fesline_visitor_access_key') || '';
    const savedDisplayName = localStorage.getItem('display_name') || '';

    // Do NOT auto-generate a visitor ID on first load.
    // Visitors start with a clean empty chat interface and only receive an ID after logging in or restoring.
    if (!savedVId) {
      setVisitorId('');
      setConversationId('');
      setHasInChatAuth(false);
      setMessages([]);
      setConversations([]);
      return;
    }

    const isAuthed = getStoredInChatAuth(savedVId);
    if (!isAuthed) {
      // Clear any leftover unauthenticated anonymous ID so the visitor must explicitly log in/restore
      setVisitorId('');
      setConversationId('');
      setHasInChatAuth(false);
      setMessages([]);
      setConversations([]);
      return;
    }
    setHasInChatAuth(true);

    const initAndFetchVisitorSession = async () => {
      try {
        const savedCId = localStorage.getItem('conversation_id') || `conv_${savedVId}`;
        const ownerId = await getOrFetchOwnerId();

        if (savedVId !== visitorId) setVisitorId(savedVId);
        if (savedCId !== conversationId) setConversationId(savedCId);

        if (savedDisplayName) {
          setVisitorProfile((prev) => ({ ...prev, name: savedDisplayName }));
        }

        // Fetch remote visitor profile
        try {
          const p = await fetchVisitorProfileFromSupabase(savedVId);
          if (p) {
            const updatedProf = {
              name: p.name || savedDisplayName || 'Visitor',
              roleOrCompany: p.roleOrCompany || 'Visitor Direct Chat',
              avatarUrl: p.avatarUrl || '',
              avatarColor: p.avatarColor || 'bg-slate-700',
            };
            setVisitorProfile(updatedProf);
            setHasInChatAuth(true);
            try {
              localStorage.setItem(`fesline_inchat_auth_${savedVId}`, '1');
              localStorage.setItem(STORAGE_KEY_VISITOR_PROFILE, JSON.stringify(updatedProf));
              if (updatedProf.name && updatedProf.name !== 'Visitor') {
                localStorage.setItem('display_name', updatedProf.name);
              }
            } catch {}
          }
        } catch (profileErr) {
          console.error('[Supabase Initial Profile Fetch Error]:', profileErr);
        }

        // Direct fetch strictly matching active conversation_id with ORDER BY created_at ASC
        try {
          let { data: dbMessages, error: dbMsgError } = await supabase
            .from('messages')
            .select('*')
            .eq('conversation_id', savedCId)
            .order('created_at', { ascending: true });

          // Fallback if messages were recorded with raw visitor_id as conversation_id
          if (!dbMsgError && (!dbMessages || dbMessages.length === 0)) {
            const { data: altMsgs } = await supabase
              .from('messages')
              .select('*')
              .or(`conversation_id.eq.${savedVId},sender_id.eq.${savedVId},receiver_id.eq.${savedVId}`)
              .order('created_at', { ascending: true });
            if (altMsgs && altMsgs.length > 0) {
              dbMessages = altMsgs;
            }
          }

          if (dbMsgError) {
            console.error('[Supabase Initial Messages Fetch Error]:', dbMsgError);
          } else if (dbMessages && Array.isArray(dbMessages)) {
            const mappedMessages: ChatMessage[] = dbMessages.map((m: any) => {
              const isOwnerMsg = m.sender === 'festus' || m.sender_id === 'festus' || m.sender_id === ownerId;
              const { text, voiceNote, attachments, replyTo } = parseMessagePayload(m.content || m.text, m.voice_note || m.voiceNote, m.attachments);
              return {
                id: m.id || generateMessageId(),
                sender: isOwnerMsg ? 'festus' : 'visitor',
                sender_id: m.sender_id || (isOwnerMsg ? ownerId : savedVId),
                receiver_id: m.receiver_id || (isOwnerMsg ? savedVId : ownerId),
                conversation_id: savedCId,
                text,
                timestamp: m.timestamp || (m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
                status: m.status || (isOwnerMsg ? 'seen' : 'unseen'),
                attachments: attachments || m.attachments || undefined,
                voiceNote,
                replyTo,
                created_at: m.created_at || new Date().toISOString(),
              };
            });

            // Strict Timestamp Sorting
            mappedMessages.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());

            // Set single unified messages array strictly scoped to this visitor, preserving in-memory voice notes
            setMessages((prevMsgs) => {
              const msgMap = new Map<string, ChatMessage>();
              for (const em of prevMsgs) if (em?.id) msgMap.set(em.id, em);
              for (const mm of mappedMessages) {
                if (mm?.id) {
                  const existing = msgMap.get(mm.id);
                  msgMap.set(mm.id, {
                    ...mm,
                    voiceNote: mm.voiceNote || existing?.voiceNote,
                  });
                }
              }
              const unified = Array.from(msgMap.values());
              unified.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
              return unified;
            });

            const lastMsg = mappedMessages[mappedMessages.length - 1];
            const updatedConv: Conversation = {
              id: savedCId,
              visitorId: savedVId,
              defaultLabel: savedDisplayName || visitorProfile.name || 'Direct Message',
              customName: savedDisplayName || visitorProfile.name || '',
              visitorName: savedDisplayName || visitorProfile.name || '',
              avatarUrl: visitorProfile.avatarUrl || '',
              roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
              avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
              unread: false,
              important: false,
              messages: mappedMessages,
              lastMessage: lastMsg?.text || (lastMsg?.voiceNote ? '🎤 Voice note' : (lastMsg?.attachments?.length ? `📎 ${lastMsg.attachments[0].name}` : 'Message')),
              lastTimestamp: lastMsg?.timestamp || '',
            };

            setConversations([updatedConv]);
            try {
              localStorage.setItem(`fesline_visitor_chat_${savedVId}`, JSON.stringify([updatedConv]));
            } catch {}
          }
        } catch (fetchMsgErr) {
          console.error('[Supabase Initial Message Query Exception]:', fetchMsgErr);
        }
      } catch (err) {
        console.error('[Visitor Session Setup Exception]:', err);
      }
    };

    initAndFetchVisitorSession();
  }, [isOwner]);

  // Visitor Resume / Continue Chat modal states
  const [isResumeModalOpen, setIsResumeModalOpen] = useState(false);
  const [resumeInput, setResumeInput] = useState('');
  const [resumeError, setResumeError] = useState<string | null>(null);
  const [copiedVisitorId, setCopiedVisitorId] = useState(false);
  const [dbWriteError, setDbWriteError] = useState<string | null>(null);

  // For visitor: clear chat confirmation modal state
  const [isVisitorClearModalOpen, setIsVisitorClearModalOpen] = useState(false);
  const [isUploadingAttachment, setIsUploadingAttachment] = useState(false);

  // Voice note recording states
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const universalRecorderRef = useRef<UniversalAudioRecorder | null>(null);
  const recordingTimerRef = useRef<any>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);

  // For owner: active selected conversation in the sidebar
  const [activeOwnerConvId, setActiveOwnerConvId] = useState<string>(() => {
    return conversations[0]?.id || visitorId;
  });

  // 1. Unified Single Array State:
  // Store all chat messages (both owner sent messages and visitor received messages) inside a single React state array (messages).
  // Never maintain separate arrays for sent vs. received messages or concatenate them manually.
  const [messages, setMessages] = useState<ChatMessage[]>(() => {
    try {
      const initialConv = conversations[0];
      if (initialConv?.messages && Array.isArray(initialConv.messages)) {
        return [...initialConv.messages].sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      }
    } catch {}
    return [];
  });

  // Clean inline message editing state (strictly for messages sent by the active user)
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState<string>('');
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);

  // Swipe-to-reply / quoted reply state
  const [replyingTo, setReplyingTo] = useState<MessageReplyRef | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [swipingMsgId, setSwipingMsgId] = useState<string | null>(null);
  const [swipeOffsetX, setSwipeOffsetX] = useState<number>(0);
  const swipeTouchRef = useRef<{ msgId: string; startX: number; startY: number; active: boolean } | null>(null);
  const messageInputRef = useRef<HTMLInputElement | null>(null);

  // Sidebar filter for Owner: 'all' | 'important' | 'unread'
  const [sidebarFilter, setSidebarFilter] = useState<'all' | 'important' | 'unread'>('all');

  // Delete chat confirmation modal state
  const [deletingConv, setDeletingConv] = useState<Conversation | null>(null);
  const [isDeletingChat, setIsDeletingChat] = useState(false);

  // Track deleted conversation IDs to permanently prevent any resurrection glimpse
  const deletedConvIdsRef = useRef<Set<string>>((() => {
    try {
      const savedLocal = localStorage.getItem('fesline_deleted_conv_ids');
      if (savedLocal) return new Set<string>(JSON.parse(savedLocal));
      const saved = sessionStorage.getItem('fesline_deleted_conv_ids');
      if (saved) return new Set<string>(JSON.parse(saved));
    } catch {}
    return new Set<string>();
  })());

  const isFetchingRef = useRef(false);
  const pendingRefetchRef = useRef(false);
  const refetchTimerRef = useRef<number | null>(null);

  const scheduleFetchChats = (delayMs = 180) => {
    if (refetchTimerRef.current !== null) {
      window.clearTimeout(refetchTimerRef.current);
    }
    refetchTimerRef.current = window.setTimeout(() => {
      refetchTimerRef.current = null;
      void fetchChatsFromServer();
    }, delayMs);
  };

  // Active conversation thread reference anchors for Realtime subscription closures
  const activeOwnerConvIdRef = useRef(activeOwnerConvId);
  useEffect(() => { activeOwnerConvIdRef.current = activeOwnerConvId; }, [activeOwnerConvId]);
  const isOwnerRef = useRef(isOwner);
  useEffect(() => { isOwnerRef.current = isOwner; }, [isOwner]);
  const visitorIdRef = useRef(visitorId);
  useEffect(() => { visitorIdRef.current = visitorId; }, [visitorId]);
  const conversationIdRef = useRef(conversationId);
  useEffect(() => { conversationIdRef.current = conversationId; }, [conversationId]);

  // Fetch chats from server (isolated: Owner sees all threads, Visitor only sees their own thread)
  const fetchChatsFromServer = async () => {
    if (isFetchingRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    isFetchingRef.current = true;
    try {
      const inOwnerMode = isOwnerRef.current;

      // 4. Strict Session & Identity Isolation for Visitors:
      // For New Visitors: Initialize the chat view as a clean, empty state.
      // Do not automatically load or associate any existing conversation until InChat profile setup or valid token.
      if (!inOwnerMode) {
        const currVisId = visitorIdRef.current || getStoredVisitorId();
        const currCId = conversationIdRef.current || (currVisId ? `conv_${currVisId}` : '');
        const savedName = typeof localStorage !== 'undefined' ? localStorage.getItem('display_name') : null;

        if (!currVisId) {
          return;
        }

        try {
          const ownerId = await getOrFetchOwnerId();
          const safeCId = ensureValidUuid(currCId);

          // 2 & 5. Reliable State Synchronization & Strict Timestamp Sorting:
          // Query Supabase directly using ORDER BY created_at ASC
          const { data: dbMessages, error: dbMsgError } = await supabase
            .from('messages')
            .select('*')
            .or(`conversation_id.eq.${currCId},conversation_id.eq.${safeCId},conversation_id.eq.conv_${currVisId},conversation_id.eq.${currVisId},and(sender_id.eq.${currVisId},receiver_id.eq.${ownerId}),and(sender_id.eq.${ownerId},receiver_id.eq.${currVisId})`)
            .order('created_at', { ascending: true });

          if (!dbMsgError && dbMessages && Array.isArray(dbMessages)) {
            const mappedMessages: ChatMessage[] = dbMessages.map((m: any) => {
              const isOwnerMsg = m.sender === 'festus' || m.sender_id === 'festus' || m.sender_id === ownerId;
              const { text, voiceNote, attachments, replyTo } = parseMessagePayload(m.content || m.text, m.voice_note || m.voiceNote, m.attachments);
              return {
                id: m.id || generateMessageId(),
                sender: isOwnerMsg ? 'festus' : 'visitor',
                sender_id: m.sender_id || (isOwnerMsg ? ownerId : currVisId),
                receiver_id: m.receiver_id || (isOwnerMsg ? currVisId : ownerId),
                conversation_id: currCId,
                text,
                timestamp: m.timestamp || (m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
                status: m.status || (isOwnerMsg ? 'seen' : 'unseen'),
                attachments: attachments || m.attachments || undefined,
                voiceNote,
                replyTo,
                created_at: m.created_at || new Date().toISOString(),
              };
            });

            // Strict Timestamp Sorting
            mappedMessages.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());

            // 1. Unified Single Array State (preserving in-memory voice notes)
            setMessages((prevMsgs) => {
              const msgMap = new Map<string, ChatMessage>();
              for (const em of prevMsgs) if (em?.id) msgMap.set(em.id, em);
              for (const mm of mappedMessages) {
                if (mm?.id) {
                  const existing = msgMap.get(mm.id);
                  msgMap.set(mm.id, {
                    ...mm,
                    voiceNote: mm.voiceNote || existing?.voiceNote,
                  });
                }
              }
              const unified = Array.from(msgMap.values());
              unified.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
              return unified;
            });

            const lastMsg = mappedMessages[mappedMessages.length - 1];
            const updatedConv: Conversation = {
              id: currCId,
              visitorId: currVisId,
              defaultLabel: savedName || visitorProfile.name || 'Direct Message',
              customName: savedName || visitorProfile.name || '',
              visitorName: savedName || visitorProfile.name || '',
              avatarUrl: visitorProfile.avatarUrl || '',
              roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
              avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
              unread: false,
              important: false,
              messages: mappedMessages,
              lastMessage: lastMsg?.text || (lastMsg?.voiceNote ? '🎤 Voice note' : (lastMsg?.attachments?.length ? `📎 ${lastMsg.attachments[0].name}` : '')),
              lastTimestamp: lastMsg?.timestamp || '',
            };

            setConversations([updatedConv]);
            try {
              localStorage.setItem(`fesline_visitor_chat_${currVisId}`, JSON.stringify([updatedConv]));
            } catch {}
          }
        } catch (visSyncErr) {
          console.warn('[Visitor Chat Sync Warning]:', visSyncErr);
        }
        return;
      }

      // Owner Mode: Synchronize all conversation threads for the Owner inbox panel
      const fetched = await fetchChatsFromServerHelper(deletedConvIdsRef.current);
      if (fetched && Array.isArray(fetched)) {
        const cleaned = fetched.filter((c: any) => c && c.id && !deletedConvIdsRef.current.has(c.id));
        setConversations(prev => {
          const mergedMap = new Map<string, Conversation>();

          // 1. Add cleaned server conversations
          for (const c of cleaned) {
            if (c && c.id) mergedMap.set(c.id, c);
          }

          // 2. Preserve any active local conversation messages in prev that haven't synced yet
          for (const localC of prev) {
            if (localC && localC.id && localC.messages && localC.messages.length > 0 && !deletedConvIdsRef.current.has(localC.id)) {
              const serverC = mergedMap.get(localC.id);
              if (!serverC) {
                mergedMap.set(localC.id, localC);
              } else {
                const msgMap = new Map<string, ChatMessage>();
                for (const m of serverC.messages || []) if (m && m.id) msgMap.set(m.id, m);
                for (const m of localC.messages || []) if (m && m.id) msgMap.set(m.id, m);
                const mergedMsgs = Array.from(msgMap.values());

                mergedMap.set(localC.id, {
                  ...serverC,
                  messages: mergedMsgs,
                  lastMessage: mergedMsgs[mergedMsgs.length - 1]?.text || serverC.lastMessage || localC.lastMessage || 'New message',
                  lastTimestamp: mergedMsgs[mergedMsgs.length - 1]?.timestamp || serverC.lastTimestamp || localC.lastTimestamp || '',
                });
              }
            }
          }

          const finalConvs = Array.from(mergedMap.values());

          // Automatically select first active conversation if activeOwnerConvId is not yet established
          if (finalConvs.length > 0) {
            const currentActive = activeOwnerConvIdRef.current;
            const exists = finalConvs.some((c) => c.id === currentActive || c.visitorId === currentActive?.replace(/^conv_/, ''));
            if (!currentActive || !exists || currentActive === 'inbox-empty') {
              const nextId = finalConvs[0].id;
              setActiveOwnerConvId(nextId);
              activeOwnerConvIdRef.current = nextId;
            }
          }

          // Sync unified messages state for the active conversation thread
          const currOwnerId = activeOwnerConvIdRef.current;
          const activeConvTarget = finalConvs.find((c) => c.id === currOwnerId || c.visitorId === currOwnerId.replace(/^conv_/, ''));

          if (activeConvTarget?.messages && Array.isArray(activeConvTarget.messages)) {
            setMessages((prevMsgs) => {
              const msgMap = new Map<string, ChatMessage>();
              for (const m of prevMsgs) if (m?.id) msgMap.set(m.id, m);
              for (const m of activeConvTarget.messages) if (m?.id) msgMap.set(m.id, m);
              const unified = Array.from(msgMap.values());
              unified.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
              return unified;
            });
          }

          const currentStr = JSON.stringify(prev);
          const finalStr = JSON.stringify(finalConvs);
          if (currentStr !== finalStr) {
            try {
              localStorage.setItem(STORAGE_KEY_CHATS, finalStr);
            } catch {}
            return finalConvs;
          }
          return prev;
        });
      }
    } finally {
      isFetchingRef.current = false;
      if (pendingRefetchRef.current) {
        pendingRefetchRef.current = false;
        scheduleFetchChats(140);
      }
    }
  };

  // Real-time synchronization, reconnect recovery, and lightweight visibility-aware fallback
  useEffect(() => {
    void fetchChatsFromServer();

    const handleStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY_CHATS && e.newValue) {
        try {
          const updated = JSON.parse(e.newValue);
          if (Array.isArray(updated)) {
            const cleaned = updated.filter((c: any) => !deletedConvIdsRef.current.has(c.id));
            setConversations(cleaned);
          }
        } catch {}
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        scheduleFetchChats(120);
      }
    };

    const handleOnline = () => {
      scheduleFetchChats(150);
    };

    const handleFocus = () => {
      scheduleFetchChats(150);
    };

    // Gentle reconnect safety sync only when tab is visible and Messaging view is open
    const fallbackTimer = isActive
      ? window.setInterval(() => {
          if (document.visibilityState === 'visible' && navigator.onLine !== false) {
            void fetchChatsFromServer();
          }
        }, 25_000)
      : null;

    // SSE Stream Subscription only for local dev server when active & authorized (cuts redundant bandwidth in production)
    let sseSource: EventSource | null = null;
    const isLocalHost =
      typeof window !== 'undefined' &&
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
    if (isActive && isLocalHost && !isOwnerRef.current && conversationIdRef.current) {
      try {
        sseSource = new EventSource(`/api/chats/stream?conversationId=${encodeURIComponent(conversationIdRef.current)}`);
        sseSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data && data.conversations && Array.isArray(data.conversations)) {
              const cleaned = data.conversations.filter((c: any) => c && c.id && !deletedConvIdsRef.current.has(c.id));
              if (cleaned.length > 0) {
                setConversations(cleaned);
              }
            }
          } catch {}
        };
      } catch {}
    }

    window.addEventListener('storage', handleStorage);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    window.addEventListener('visibilitychange', handleVisibility);

    return () => {
      if (fallbackTimer !== null) window.clearInterval(fallbackTimer);
      if (refetchTimerRef.current !== null) {
        window.clearTimeout(refetchTimerRef.current);
        refetchTimerRef.current = null;
      }
      if (sseSource) sseSource.close();
      window.removeEventListener('storage', handleStorage);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [isActive]);

  // 3. Dedicated Realtime Messaging & Inbox Subscription Effect:
  // Re-subscribes whenever isOwner, conversationId, or visitorId changes to guarantee cross-browser delivery
  useEffect(() => {
    fetchChatsFromServer();

    // 3. Global Realtime Inbox Subscription:
    // In Owner Panel, subscribes globally to all row insertions on public.messages and public.conversations
    // using supabase.channel('global-owner-inbox') without scoping filter to a single active conversation ID
    const currentActiveConvId = isOwner ? undefined : (conversationId || `conv_${visitorId}`);

    const unsubMessagesStream = subscribeToSupabaseMessagesRealtime({
      conversationId: currentActiveConvId,
      isOwner,
      onNewConversation: (convRow) => {
        if (!isOwnerRef.current) return;
        const targetId = convRow.id;
        const vId = convRow.visitor_id || (targetId ? targetId.replace(/^conv_/, '') : '');
        if (!targetId || deletedConvIdsRef.current.has(targetId) || deletedConvIdsRef.current.has(vId)) return;

        setConversations((prev) => {
          if (prev.some((c) => c.id === targetId || c.visitorId === vId)) return prev;
          const newConv: Conversation = {
            id: targetId,
            visitorId: vId,
            defaultLabel: convRow.visitor_name || convRow.display_name || convRow.default_label || 'Visitor',
            customName: convRow.custom_name || '',
            visitorName: convRow.visitor_name || convRow.display_name || 'Visitor',
            avatarUrl: convRow.avatar_url || '',
            avatarColor: convRow.avatar_color || 'bg-slate-700',
            roleOrCompany: convRow.role_or_company || 'Visitor Inquiry',
            unread: true,
            important: false,
            messages: [],
            lastMessage: convRow.last_message || 'New inquiry',
            lastTimestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          };
          const result = [newConv, ...prev];
          try {
            localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(result));
          } catch {}
          return result;
        });
      },
      onNewMessage: (msgRow, convId) => {
        const isOwnerMsg = msgRow.sender === 'festus' || msgRow.sender_id === 'festus' || msgRow.sender_id === resolvedOwnerId;
        const rawTargetId = convId || msgRow.conversation_id || msgRow.id;
        if (!rawTargetId) return;

        const targetId = rawTargetId.startsWith('conv_') ? rawTargetId : `conv_${rawTargetId}`;
        const vId = msgRow.visitor_id || targetId.replace(/^conv_/, '');
        if (deletedConvIdsRef.current.has(targetId) || deletedConvIdsRef.current.has(vId)) return;

        const { text, voiceNote, attachments, replyTo } = parseMessagePayload(msgRow.content || msgRow.text, msgRow.voice_note || msgRow.voiceNote, msgRow.attachments);
        const lastMsgText = text || (voiceNote ? '🎤 Voice note' : (attachments?.length ? `📎 ${attachments[0].name}` : (msgRow.last_message || 'New message')));
        const lastTimeStr = msgRow.timestamp || (msgRow.created_at ? new Date(msgRow.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));

        const newMsgObj: ChatMessage = {
          id: msgRow.id || generateMessageId(),
          sender: isOwnerMsg ? 'festus' : 'visitor',
          sender_id: msgRow.sender_id || (isOwnerMsg ? resolvedOwnerId : vId),
          receiver_id: msgRow.receiver_id || (isOwnerMsg ? vId : resolvedOwnerId),
          conversation_id: targetId,
          text,
          timestamp: lastTimeStr,
          status: msgRow.status || (isOwnerMsg ? 'seen' : 'unseen'),
          attachments: attachments || msgRow.attachments || undefined,
          voiceNote,
          replyTo: replyTo || msgRow.replyTo || undefined,
          created_at: msgRow.created_at || new Date().toISOString(),
        };

        // 1. FIX REALTIME MESSAGE APPENDING & CHRONOLOGICAL INTERLEAVING:
        // Combine previous and new messages, deduplicate, and strictly re-sort chronologically:
        // messages.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        const curOwnerConvId = activeOwnerConvIdRef.current;
        const curVisId = visitorIdRef.current;
        const curConvId = conversationIdRef.current;
        const isOwnerView = isOwnerRef.current;

        // Session Isolation: Strictly scope the active message stream to conversation_id === activeConversationId
        const isForActiveThread = isOwnerView
          ? (targetId === curOwnerConvId || vId === curOwnerConvId.replace(/^conv_/, '') || curOwnerConvId === `conv_${vId}` || curOwnerConvId === vId)
          : (targetId === curConvId || targetId === `conv_${curVisId}` || vId === curVisId);

        if (isForActiveThread) {
          setMessages((prev) => {
            const existingIdx = prev.findIndex((m) => m.id === newMsgObj.id);
            if (existingIdx >= 0) {
              const existing = prev[existingIdx];
              const updated = [...prev];
              updated[existingIdx] = {
                ...existing,
                ...newMsgObj,
                voiceNote: newMsgObj.voiceNote || existing.voiceNote,
              };
              return updated;
            }
            const updated = [...prev, newMsgObj];
            return updated.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
          });

          // If broadcast payload was flagged for full database fetch or missing media content, fetch immediately
          if (msgRow._needsFullFetch || (msgRow.voiceNote && msgRow.voiceNote._needsFetch) || (!voiceNote?.url && (msgRow.content?.includes('__VOICENOTE__') || msgRow.content?.includes('__MSG_PAYLOAD__')))) {
            if (newMsgObj.id) {
              (async () => {
                try {
                  const { data: fullRow } = await supabase
                    .from('messages')
                    .select('*')
                    .eq('id', newMsgObj.id)
                    .maybeSingle();
                  if (fullRow) {
                    const parsedFull = parseMessagePayload(fullRow.content || fullRow.text, fullRow.voice_note || fullRow.voiceNote, fullRow.attachments);
                    setMessages((prev) =>
                      prev.map((m) =>
                        m.id === fullRow.id
                          ? {
                              ...m,
                              text: parsedFull.text,
                              voiceNote: parsedFull.voiceNote || m.voiceNote,
                              attachments: parsedFull.attachments || m.attachments,
                              replyTo: parsedFull.replyTo || m.replyTo,
                            }
                          : m
                      )
                    );
                  }
                } catch {}
              })();
            }
          }
        }

        // 3. Dynamic Inbox Update:
        // When a message arrives from ANY visitor_id (new or existing), dynamically update
        // or insert that entry at the top of the Owner's "Visitor Inquiries" list in real time
        setConversations((prev) => {
          const existingIdx = prev.findIndex((c) => c.id === targetId || c.id === `conv_${vId}` || c.visitorId === vId || c.id === vId);

          if (existingIdx >= 0) {
            const existing = prev[existingIdx];
            let updatedMsgs = existing.messages || [];

            const msgIdx = updatedMsgs.findIndex((m) => m.id === newMsgObj.id);
            if (msgIdx >= 0) {
              const exMsg = updatedMsgs[msgIdx];
              updatedMsgs[msgIdx] = {
                ...exMsg,
                ...newMsgObj,
                voiceNote: newMsgObj.voiceNote || exMsg.voiceNote,
              };
            } else {
              updatedMsgs = [...updatedMsgs, newMsgObj];
              updatedMsgs.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
            }

            const updatedConv: Conversation = {
              ...existing,
              id: targetId,
              visitorId: vId,
              lastMessage: lastMsgText,
              lastTimestamp: lastTimeStr,
              unread: isOwnerMsg ? existing.unread : true,
              messages: updatedMsgs,
            };

            // Move updated conversation to top of the inquiries list
            const remaining = prev.filter((_, idx) => idx !== existingIdx);
            const result = [updatedConv, ...remaining];

            try {
              if (isOwnerView) {
                localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(result));
              } else {
                localStorage.setItem(`fesline_visitor_chat_${vId}`, JSON.stringify([updatedConv]));
              }
            } catch {}
            return result;
          } else {
            // Add as a single new entry at top of inquiries list
            const newConv: Conversation = {
              id: targetId,
              visitorId: vId,
              defaultLabel: msgRow.display_name || msgRow.visitorName || msgRow.sender_name || 'Visitor',
              customName: msgRow.display_name || msgRow.visitorName || '',
              visitorName: msgRow.display_name || msgRow.visitorName || 'Visitor',
              avatarUrl: msgRow.avatar_url || '',
              avatarColor: msgRow.avatar_color || 'bg-slate-700',
              roleOrCompany: msgRow.role_subject || msgRow.role_or_company || 'Visitor Inquiry',
              unread: !isOwnerMsg,
              important: false,
              lastMessage: lastMsgText,
              lastTimestamp: lastTimeStr,
              messages: [newMsgObj],
            };

            const result = [newConv, ...prev];
            try {
              if (isOwnerView) {
                localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(result));
              } else {
                localStorage.setItem(`fesline_visitor_chat_${vId}`, JSON.stringify([newConv]));
              }
            } catch {}
            return result;
          }
        });
      },
    });

    // Supabase Realtime Channel Subscription for live broadcast messaging (debounced sync only when flagged or needed)
    const unsubSupabaseRealtime = subscribeToSupabaseRealtimeChat((payload) => {
      if (payload?.message?._needsFullFetch) {
        scheduleFetchChats(180);
      }
      if (payload && payload.conversationId && payload.message) {
        const { conversationId: payloadCId, message } = payload;
        const vId = payloadCId.startsWith('conv_') ? payloadCId.replace(/^conv_/, '') : payloadCId;

        const isOwnerMsg = message.sender === 'festus' || message.sender_id === 'festus' || message.sender_id === resolvedOwnerId;
        const newRealtimeMsg: ChatMessage = {
          id: message.id || generateMessageId(),
          sender: isOwnerMsg ? 'festus' : 'visitor',
          sender_id: message.sender_id || (isOwnerMsg ? resolvedOwnerId : vId),
          receiver_id: message.receiver_id || (isOwnerMsg ? vId : resolvedOwnerId),
          conversation_id: payloadCId,
          text: message.text || '',
          timestamp: message.timestamp || (message.created_at ? new Date(message.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
          status: message.status || (isOwnerMsg ? 'seen' : 'unseen'),
          attachments: message.attachments || undefined,
          voiceNote: message.voiceNote || undefined,
          created_at: message.created_at || new Date().toISOString(),
        };

        const curOwnerConvId = activeOwnerConvIdRef.current;
        const curVisId = visitorIdRef.current;
        const curConvId = conversationIdRef.current;
        const isOwnerView = isOwnerRef.current;

        const isForActiveThread = isOwnerView
          ? (payloadCId === curOwnerConvId || vId === curOwnerConvId.replace(/^conv_/, '') || curOwnerConvId === `conv_${vId}` || curOwnerConvId === vId)
          : (payloadCId === curConvId || payloadCId === `conv_${curVisId}` || vId === curVisId);

        if (isForActiveThread) {
          setMessages((prev) => {
            if (prev.some((m) => m.id === newRealtimeMsg.id)) return prev;
            const updated = [...prev, newRealtimeMsg];
            return updated.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
          });
        }

        setConversations((prev) => {
          if (deletedConvIdsRef.current.has(payloadCId)) return prev;
          const idx = prev.findIndex((c) => c.id === payloadCId || c.id === `conv_${vId}` || c.visitorId === vId || c.id === vId);
          if (idx >= 0) {
            const existing = prev[idx];
            if (existing.messages.some((m) => m.id === message.id)) return prev;
            const updatedMsgs = [...existing.messages, newRealtimeMsg];
            updatedMsgs.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());

            const updatedConv: Conversation = {
              ...existing,
              unread: message.sender === 'visitor',
              messages: updatedMsgs,
              lastMessage: message.text || (message.voiceNote ? '🎤 Voice note' : 'Attachment'),
              lastTimestamp: message.timestamp,
            };

            const remaining = prev.filter((_, i) => i !== idx);
            const updated = [updatedConv, ...remaining];
            try {
              if (isOwnerView) {
                localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
              } else {
                localStorage.setItem(`fesline_visitor_chat_${vId}`, JSON.stringify(updated));
              }
            } catch {}
            return updated;
          } else if (isOwnerView) {
            const newConv: Conversation = {
              id: payloadCId,
              visitorId: vId,
              defaultLabel: message.sender_name || 'Visitor',
              customName: '',
              visitorName: message.sender_name || 'Visitor',
              avatarUrl: '',
              avatarColor: 'bg-slate-700',
              roleOrCompany: 'Visitor Inquiry',
              unread: !isOwnerMsg,
              important: false,
              lastMessage: message.text || 'New message',
              lastTimestamp: message.timestamp || new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              messages: [newRealtimeMsg],
            };
            const updated = [newConv, ...prev];
            try {
              localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
            } catch {}
            return updated;
          }
          return prev;
        });
      }
    });

    return () => {
      unsubMessagesStream();
      unsubSupabaseRealtime();
    };
  }, [isOwner, conversationId, visitorId]);

  // Active conversation depending on whether user is Owner or Visitor
  const activeConversation: Conversation = useMemo(() => {
    const sortChronological = (msgs: ChatMessage[]) => {
      return [...msgs].sort((a, b) => {
        const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
        const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
        return timeA - timeB;
      });
    };

    if (!isOwner) {
      // Find visitor's conversation in master list by conversationId or visitorId
      const targetId = conversationId || myDeterministicConvId;
      const found = conversations.find((c) => c.id === conversationId || c.id === visitorId || c.id === myDeterministicConvId);
      if (found) {
        return {
          ...found,
          id: targetId,
          visitorName: visitorProfile.name || found.visitorName || found.customName,
          customName: visitorProfile.name || found.customName,
          avatarUrl: visitorProfile.avatarUrl !== undefined ? visitorProfile.avatarUrl : found.avatarUrl,
          roleOrCompany: visitorProfile.roleOrCompany || found.roleOrCompany,
          messages: messages.length > 0 ? messages : sortChronological(found.messages || []),
        };
      }
      return {
        id: targetId,
        defaultLabel: visitorProfile.name || 'Direct Message',
        customName: visitorProfile.name || '',
        visitorName: visitorProfile.name || '',
        avatarUrl: visitorProfile.avatarUrl || '',
        roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
        avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
        unread: false,
        important: false,
        messages: messages
      };
    }

    const validOwnerConvs = conversations.filter((c) => c && ((c.messages && c.messages.length > 0) || Boolean(c.lastMessage)));
    const found = validOwnerConvs.find((c) => c.id === activeOwnerConvId);
    if (found) {
      return {
        ...found,
        messages: messages.length > 0 ? messages : sortChronological(found.messages || []),
      };
    }
    const fallback = validOwnerConvs[0];
    if (fallback) {
      return {
        ...fallback,
        messages: messages.length > 0 ? messages : sortChronological(fallback.messages || []),
      };
    }
    return {
      id: 'inbox-empty',
      defaultLabel: 'Inbox',
      roleOrCompany: 'Visitor Inquiries',
      unread: false,
      important: false,
      messages: messages
    };
  }, [isOwner, visitorId, conversationId, myDeterministicConvId, conversations, activeOwnerConvId, visitorProfile, messages]);

  // Header Avatar Size Adjustment ('sm' | 'md' | 'lg')
  const [headerAvatarSize, setHeaderAvatarSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [showHeaderSettings, setShowHeaderSettings] = useState(false);

  // Search Functionality State
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFilterType, setSearchFilterType] = useState<'all' | 'messages' | 'files'>('all');

  // Input message state with auto-draft restore across page visits
  const [inputMessage, setInputMessage] = useState<string>(() => {
    try {
      return localStorage.getItem('fesline_chat_draft') || '';
    } catch {
      return '';
    }
  });

  const updateInputMessage = (val: string) => {
    setInputMessage(val);
    try {
      if (val.trim()) {
        localStorage.setItem('fesline_chat_draft', val);
      } else {
        localStorage.removeItem('fesline_chat_draft');
      }
    } catch {}
  };

  // 2. VISITOR SESSION RECOVERY VIA UNIQUE ID:
  // Directly queries Supabase for messages matching restoredConvId ordered by created_at ASC,
  // sets active visitor_id and conversation_id in localStorage, loads fetched array into React state,
  // and subscribes the Realtime listener to that specific conversation_id
  const handleRestoreSessionById = async (targetId: string): Promise<boolean> => {
    setResumeError(null);
    const target = targetId.trim();
    if (!target) {
      setResumeError('Please enter your Visitor Identity Code or access key.');
      return false;
    }

    const cleanVId = target.replace(/^conv_/, '');
    const restoredConvId = `conv_${cleanVId}`;
    const ownerId = await getOrFetchOwnerId();

    try {
      // Direct query Supabase:
      // supabase.from('messages').select('*').eq('conversation_id', restoredConvId).order('created_at', { ascending: true })
      let { data: dbMessages, error: msgError } = await supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', restoredConvId)
        .order('created_at', { ascending: true });

      // Fallback if messages were recorded with clean visitor ID as conversation_id
      if (!msgError && (!dbMessages || dbMessages.length === 0)) {
        const { data: altMsgs } = await supabase
          .from('messages')
          .select('*')
          .or(`conversation_id.eq.${cleanVId},and(sender_id.eq.${cleanVId},receiver_id.eq.${ownerId}),and(sender_id.eq.${ownerId},receiver_id.eq.${cleanVId})`)
          .order('created_at', { ascending: true });
        if (altMsgs && altMsgs.length > 0) {
          dbMessages = altMsgs;
        }
      }

      // Check remote visitor_profiles for matching profile details
      let profileMatch: any = null;
      try {
        const { data: pData } = await supabase
          .from('visitor_profiles')
          .select('*')
          .or(`visitor_id.eq.${cleanVId},visitor_id.eq.${target}`)
          .maybeSingle();
        if (pData) profileMatch = pData;
      } catch {}

      const hasMessages = !msgError && dbMessages && Array.isArray(dbMessages) && dbMessages.length > 0;

      if (!profileMatch && !hasMessages) {
        setResumeError(`No session found matching "${target}". Check your Visitor ID or create a new profile.`);
        return false;
      }

      // Flush active chat state before loading restored messages
      setMessages([]);
      setConversations([]);

      const mappedMessages: ChatMessage[] = (dbMessages || []).map((m: any) => {
        const isOwnerMsg = m.sender === 'festus' || m.sender_id === 'festus' || m.sender_id === ownerId;
        const { text, voiceNote, attachments, replyTo } = parseMessagePayload(m.content || m.text, m.voice_note || m.voiceNote, m.attachments);
        return {
          id: m.id || generateMessageId(),
          sender: isOwnerMsg ? 'festus' : 'visitor',
          sender_id: m.sender_id || (isOwnerMsg ? ownerId : cleanVId),
          receiver_id: m.receiver_id || (isOwnerMsg ? cleanVId : ownerId),
          conversation_id: restoredConvId,
          text,
          timestamp: m.timestamp || (m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
          status: m.status || (isOwnerMsg ? 'seen' : 'unseen'),
          attachments: attachments || m.attachments || undefined,
          voiceNote,
          replyTo,
          created_at: m.created_at || new Date().toISOString(),
        };
      });

      // Strict Chronological Timestamp Sorting
      mappedMessages.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());

      // Load fetched message array into React state
      setMessages(mappedMessages);

      const restoredName = profileMatch?.display_name || profileMatch?.name || 'Visitor';
      const restoredProfile: VisitorMessagingProfile = {
        name: restoredName,
        roleOrCompany: profileMatch?.role_subject || profileMatch?.role_or_company || 'Visitor Direct Chat',
        avatarUrl: profileMatch?.avatar_url || '',
        avatarColor: profileMatch?.avatar_color || 'bg-slate-700',
      };

      visitorIdRef.current = cleanVId;
      conversationIdRef.current = restoredConvId;
      setVisitorProfile(restoredProfile);
      setVisitorId(cleanVId);
      setConversationId(restoredConvId);
      setHasInChatAuth(true);

      const lastMsg = mappedMessages[mappedMessages.length - 1];
      const singleVisitorConv: Conversation = {
        id: restoredConvId,
        visitorId: cleanVId,
        defaultLabel: restoredName,
        customName: restoredName,
        visitorName: restoredName,
        avatarUrl: restoredProfile.avatarUrl,
        avatarColor: restoredProfile.avatarColor,
        roleOrCompany: restoredProfile.roleOrCompany,
        unread: false,
        important: false,
        messages: mappedMessages,
        lastMessage: lastMsg?.text || (lastMsg?.voiceNote ? '🎤 Voice note' : (lastMsg?.attachments?.length ? `📎 ${lastMsg.attachments[0].name}` : '')),
        lastTimestamp: lastMsg?.timestamp || '',
      };

      setConversations([singleVisitorConv]);

      // Save active visitor_id and conversation_id (conv_ + visitor_id) in localStorage
      try {
        localStorage.setItem('visitor_id', cleanVId);
        localStorage.setItem('conversation_id', restoredConvId);
        localStorage.setItem(STORAGE_KEY_VISITOR_ID, cleanVId);
        localStorage.setItem('fesline_visitor_access_key', cleanVId);
        localStorage.setItem('fesline_current_visitor_id', cleanVId);
        localStorage.setItem('fesline_current_conversation_id', restoredConvId);
        localStorage.setItem(`fesline_inchat_auth_${cleanVId}`, '1');
        localStorage.setItem('display_name', restoredName);
        localStorage.setItem('role_subject', restoredProfile.roleOrCompany || '');
        localStorage.setItem(STORAGE_KEY_VISITOR_PROFILE, JSON.stringify(restoredProfile));
        localStorage.setItem(`fesline_visitor_chat_${cleanVId}`, JSON.stringify([singleVisitorConv]));
        sessionStorage.setItem(STORAGE_KEY_VISITOR_ID, cleanVId);
        document.cookie = `fesline_visitor_id=${encodeURIComponent(cleanVId)}; path=/; max-age=31536000; SameSite=Lax`;
      } catch {}

      setIsResumeModalOpen(false);
      setIsVisitorProfileModalOpen(false);
      setResumeInput('');
      setShowMailNotice(`Session restored! Loaded ${mappedMessages.length} message${mappedMessages.length === 1 ? '' : 's'}.`);
      return true;
    } catch (err: any) {
      console.error('[Session Restore Exception]:', err);
      setResumeError(err?.message || 'Error occurred while restoring session.');
      return false;
    }
  };

  const handleResumeConversation = async (e: React.FormEvent) => {
    e.preventDefault();
    await handleRestoreSessionById(resumeInput);
  };

  const [attachedFiles, setAttachedFiles] = useState<ChatAttachment[]>([]);

  // Rename contact modal state (Owner only)
  const [editingConv, setEditingConv] = useState<Conversation | null>(null);
  const [editNameInput, setEditNameInput] = useState('');
  const [editRoleInput, setEditRoleInput] = useState('');

  // Mobile drawer & active owner chat state for Owner
  const [isMobileListOpen, setIsMobileListOpen] = useState<boolean>(() => isOwner);
  const [isOwnerChatSelected, setIsOwnerChatSelected] = useState<boolean>(false);

  useEffect(() => {
    if (isOwner) {
      setIsMobileListOpen(true);
      setIsOwnerChatSelected(false);
    }
  }, [isOwner]);

  // Mark incoming messages as 'seen' in Supabase whenever actively viewing Messaging
  useEffect(() => {
    if (!isActive) return;
    if (isOwner) {
      if (isOwnerChatSelected && activeOwnerConvId && activeOwnerConvId !== 'inbox-empty') {
        markConversationMessagesAsSeenInSupabase({
          conversationId: activeOwnerConvId,
          readerRole: 'owner',
        });
      }
    } else {
      const currVId = visitorId || getStoredVisitorId();
      const currCId = conversationId || (currVId ? `conv_${currVId}` : '');
      if (currVId && currCId) {
        markConversationMessagesAsSeenInSupabase({
          conversationId: currCId,
          readerRole: 'visitor',
          visitorId: currVId,
        });
      }
    }
  }, [isActive, isOwner, isOwnerChatSelected, activeOwnerConvId, conversationId, visitorId, messages.length]);

  // Direct mail notification toast
  const [showMailNotice, setShowMailNotice] = useState<string | null>(null);

  // Full-screen image preview modal state
  const [selectedChatImage, setSelectedChatImage] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingR2CleanupRef = useRef<Map<string, Pick<R2UploadResult, 'metadata' | 'cleanupToken'>>>(new Map());
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatFeedRef = useRef<HTMLDivElement>(null);
  const isUserScrolledUpRef = useRef(false);
  const [isUserScrolledUp, setIsUserScrolledUp] = useState(false);
  const prevMessagesLengthRef = useRef(messages.length);

  // User scroll detection in chat feed container (prevents auto-scroll when user scrolls up to view past messages)
  const handleChatScroll = useCallback(() => {
    const el = chatFeedRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isScrolledUp = distanceFromBottom > 120;
    isUserScrolledUpRef.current = isScrolledUp;
    setIsUserScrolledUp(isScrolledUp);
  }, []);

  // Safe inner-container scroll that scrolls ONLY the chat feed container, NEVER shifting upper rigid headers or base
  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth', force = false) => {
    const el = chatFeedRef.current;
    if (!el) return;
    if (!force && isUserScrolledUpRef.current) return;
    if (behavior === 'auto') {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior });
    }
  }, []);

  // Initial scroll to bottom when entering conversation or switching threads
  useEffect(() => {
    isUserScrolledUpRef.current = false;
    setIsUserScrolledUp(false);
    const timer = setTimeout(() => {
      scrollToBottom('auto', true);
    }, 80);
    return () => clearTimeout(timer);
  }, [activeOwnerConvId, isOwner, conversationId, scrollToBottom]);

  // Handle new incoming messages: only scroll down if user is ALREADY near the bottom.
  // When user is reading past messages (isUserScrolledUp === true), keep their scroll position untouched!
  useEffect(() => {
    const prevLen = prevMessagesLengthRef.current;
    const currentLen = messages.length;
    prevMessagesLengthRef.current = currentLen;

    if (currentLen > prevLen) {
      if (!isUserScrolledUpRef.current) {
        scrollToBottom('smooth', false);
      }
    }
  }, [messages.length, scrollToBottom]);

  // Unified Thread Message Loading: When owner selects a visitor thread or visitor opens chat,
  // load all chronological messages directly from Supabase to guarantee complete thread rendering
  useEffect(() => {
    const targetCId = isOwner ? activeOwnerConvId : (conversationId || `conv_${visitorId}`);
    if (!targetCId || targetCId === 'inbox-empty') {
      setMessages([]);
      return;
    }

    // Pre-populate unified single array state from local cache if available
    const localThread = conversations.find((c) => c.id === targetCId || c.id === `conv_${targetCId.replace(/^conv_/, '')}` || c.visitorId === targetCId);
    if (localThread?.messages && Array.isArray(localThread.messages) && localThread.messages.length > 0) {
      const localSorted = [...localThread.messages];
      localSorted.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      setMessages(localSorted);
    }

    const loadThreadMessages = async () => {
      try {
        const vId = targetCId.startsWith('conv_') ? targetCId.replace(/^conv_/, '') : targetCId;
        const ownerId = await getOrFetchOwnerId();
        const safeCId = ensureValidUuid(targetCId);

        // 2. Strict Timestamp Sorting:
        // Ensure the SQL query fetching messages also includes `ORDER BY created_at ASC`
        const { data: dbMessages, error } = await supabase
          .from('messages')
          .select('*')
          .or(`conversation_id.eq.${targetCId},conversation_id.eq.conv_${vId},conversation_id.eq.${vId},conversation_id.eq.${safeCId},and(sender_id.eq.${vId},receiver_id.eq.${ownerId}),and(sender_id.eq.${ownerId},receiver_id.eq.${vId})`)
          .order('created_at', { ascending: true });

        if (!error && dbMessages && Array.isArray(dbMessages)) {
          const mapped: ChatMessage[] = dbMessages.map((m: any) => {
            const isOwnerMsg = m.sender === 'festus' || m.sender_id === 'festus' || m.sender_id === ownerId;
            const { text, voiceNote, attachments, replyTo } = parseMessagePayload(m.content || m.text, m.voice_note || m.voiceNote, m.attachments);
            return {
              id: m.id || generateMessageId(),
              sender: isOwnerMsg ? 'festus' : 'visitor',
              sender_id: m.sender_id || (isOwnerMsg ? ownerId : vId),
              receiver_id: m.receiver_id || (isOwnerMsg ? vId : ownerId),
              conversation_id: m.conversation_id || targetCId,
              text,
              timestamp: m.timestamp || (m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
              status: m.status || (isOwnerMsg ? 'seen' : 'unseen'),
              attachments: attachments || m.attachments || undefined,
              voiceNote,
              replyTo,
              created_at: m.created_at || new Date().toISOString(),
            };
          });

          // 2. Strict Timestamp Sorting:
          // Explicitly sort the unified array by parsing timestamps into JavaScript Date objects:
          // messages.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          mapped.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());

          // 1. Unified Single Array State (preserving in-memory voice notes)
          setMessages((prev) => {
            const currentThreadMsgs = prev.filter(m => m && (m.conversation_id === targetCId || m.conversation_id === `conv_${vId}` || m.conversation_id === vId || (!isOwner && (m.sender_id === vId || m.receiver_id === vId))));
            const msgMap = new Map<string, ChatMessage>();
            for (const em of currentThreadMsgs) if (em && em.id) msgMap.set(em.id, em);
            for (const mm of mapped) {
              if (mm && mm.id) {
                const existing = msgMap.get(mm.id);
                msgMap.set(mm.id, {
                  ...mm,
                  voiceNote: mm.voiceNote || existing?.voiceNote,
                });
              }
            }
            const merged = Array.from(msgMap.values());
            merged.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
            return merged;
          });

          setConversations((prev) => {
            const idx = prev.findIndex((c) => c.id === targetCId || c.id === `conv_${vId}` || c.id === vId);
            if (idx >= 0) {
              const existing = prev[idx];
              const msgMap = new Map<string, ChatMessage>();
              for (const em of existing.messages || []) if (em && em.id) msgMap.set(em.id, em);
              for (const mm of mapped) {
                if (mm && mm.id) {
                  const existingMsg = msgMap.get(mm.id);
                  msgMap.set(mm.id, {
                    ...mm,
                    voiceNote: mm.voiceNote || existingMsg?.voiceNote,
                  });
                }
              }
              const merged = Array.from(msgMap.values());
              merged.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
              const last = merged[merged.length - 1];

              const updatedConv: Conversation = {
                ...existing,
                messages: merged,
                lastMessage: last?.text || (last?.voiceNote ? '🎤 Voice note' : (last?.attachments?.length ? `📎 ${last.attachments[0].name}` : existing.lastMessage)),
                lastTimestamp: last?.timestamp || existing.lastTimestamp,
                lastMessageAtIso: last?.created_at || existing.lastMessageAtIso,
              };

              const nextList = prev.map((c, i) => (i === idx ? updatedConv : c));
              try {
                if (isOwner) {
                  localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(nextList));
                } else {
                  localStorage.setItem(`fesline_visitor_chat_${vId}`, JSON.stringify(nextList));
                }
              } catch {}
              return nextList;
            }
            return prev;
          });
        }
      } catch (err) {
        console.warn('[Load Thread Messages Error]:', err);
      }
    };

    loadThreadMessages();
  }, [activeOwnerConvId, isOwner, conversationId, visitorId]);

  // Owner selects a conversation from the sidebar
  const handleSelectConversation = (convId: string) => {
    setActiveOwnerConvId(convId);
    setIsMobileListOpen(false);
    setIsOwnerChatSelected(true);

    // Immediately populate unified single array state from selected conversation
    const selected = conversations.find((c) => c.id === convId);
    if (selected?.messages && Array.isArray(selected.messages) && selected.messages.length > 0) {
      const sorted = [...selected.messages];
      sorted.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      setMessages(sorted);
    } else if (convId !== activeOwnerConvId) {
      setMessages([]);
    }

    setConversations((prev) => {
      const updated = prev.map((c) => {
        if (c.id === convId) {
          return {
            ...c,
            unread: false,
            messages: c.messages.map((m) => ({ ...m, status: 'seen' as const }))
          };
        }
        return c;
      });
      try {
        localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
      } catch {}
      return updated;
    });

    markConversationMessagesAsSeenInSupabase({
      conversationId: convId,
      readerRole: 'owner',
    });
  };

  // Owner toggles important (Star) status on a conversation
  const handleToggleImportant = (convId: string, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    let nextImportantValue = false;
    setConversations((prev) => {
      const updated = prev.map((c) => {
        if (c.id === convId) {
          nextImportantValue = !c.important;
          return {
            ...c,
            important: nextImportantValue,
          };
        }
        return c;
      });
      try {
        localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
      } catch {}
      return updated;
    });

    const canonicalId = convId.startsWith('conv_') ? convId : `conv_${convId}`;
    resilientSupabaseUpsert(
      'conversations',
      {
        id: canonicalId,
        important: nextImportantValue,
        updated_at: new Date().toISOString(),
      },
      'id'
    ).catch((err) => {
      console.warn('[Conversation Important Persist Note]:', err);
    });
  };

  // Owner or visitor initiates inquiry deletion
  const handlePromptDelete = (conv: Conversation | null | undefined, e?: React.MouseEvent) => {
    if (e) {
      e.stopPropagation();
      e.preventDefault();
    }
    if (!conv || conv.id === 'inbox-empty' || (isOwner && conversations.length === 0)) {
      setShowMailNotice('No active inquiry available to delete.');
      return;
    }
    setDeletingConv(conv);
  };

  // Confirms chat / inquiry deletion (supports both owner and visitor)
  const handleConfirmDelete = async () => {
    if (!deletingConv || isDeletingChat) return;
    setIsDeletingChat(true);
    const targetId = deletingConv.id;
    const displayName = deletingConv.visitorName || deletingConv.customName || deletingConv.defaultLabel || 'Inquiry';

    try {
      // 1. Permanently record tombstone in sets & storage
      deletedConvIdsRef.current.add(targetId);
      try {
        localStorage.setItem('fesline_deleted_conv_ids', JSON.stringify(Array.from(deletedConvIdsRef.current)));
        sessionStorage.setItem('fesline_deleted_conv_ids', JSON.stringify(Array.from(deletedConvIdsRef.current)));
      } catch {}

      // 2. Clear input drafts and attachments
      updateInputMessage('');
      setAttachedFiles([]);

      // 3. Immediately remove from React state & local storage
      const remaining = conversations.filter((c) => c.id !== targetId);
      setConversations(remaining);
      try {
        localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(remaining));
      } catch {}

      if (activeOwnerConvId === targetId) {
        setActiveOwnerConvId(remaining[0]?.id || '');
      }

      // 4. If visitor deleted their active inquiry, reset session with a clean new visitorId & convId
      const cleanTargetId = targetId.replace(/^conv_/, '');
      const cleanVisitorId = (visitorId || '').replace(/^conv_/, '');
      if (
        !isOwner &&
        (visitorId === targetId ||
          cleanVisitorId === cleanTargetId ||
          targetId === `conv_${cleanVisitorId}`)
      ) {
        const freshId = `visitor_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const freshConvId = `conv_${freshId}`;
        try {
          if (cleanVisitorId) {
            localStorage.removeItem(`fesline_visitor_chat_${cleanVisitorId}`);
            localStorage.removeItem(`fesline_visitor_chat_visitor_${cleanVisitorId}`);
          }
          if (visitorId) {
            localStorage.removeItem(`fesline_visitor_chat_${visitorId}`);
          }
          localStorage.setItem('visitor_id', freshId);
          localStorage.setItem('conversation_id', freshConvId);
          localStorage.setItem(STORAGE_KEY_VISITOR_ID, freshId);
          localStorage.setItem('fesline_current_conversation_id', freshConvId);
          localStorage.setItem('fesline_visitor_access_key', freshId);
          sessionStorage.setItem(STORAGE_KEY_VISITOR_ID, freshId);
          document.cookie = `fesline_visitor_id=${encodeURIComponent(freshId)}; path=/; max-age=31536000; SameSite=Lax`;
        } catch {}
        setVisitorId(freshId);
        setConversationId(freshConvId);
      }

      // 5. Clean up from Firestore & Supabase so unread badge drops immediately
      deleteConversationFromFirestore(targetId).catch(() => {});
      deleteDirectInquiryFromFirestore(targetId).catch(() => {});
      await deleteConversationFromSupabase(targetId);

      // 6. Delete from backend database (Cloud SQL / PostgreSQL) with SSE broadcast
      const authHeaders = isOwner ? await getAuthenticatedBearerHeaders() : {};
      const res = await fetch(`/api/chats/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
        headers: authHeaders,
      });
      if (!res.ok) {
        console.warn('Backend delete returned status:', res.status);
      }

      setShowMailNotice(`Inquiry "${displayName}" deleted permanently.`);
      window.dispatchEvent(new CustomEvent('fesline_chats_updated'));
      window.dispatchEvent(new CustomEvent('fesline_unread_count_changed'));
      broadcastSupabaseChatMessage({ event: 'inquiry_deleted', targetId });
    } catch (err) {
      console.warn('Delete error:', err);
      setShowMailNotice(`Inquiry "${displayName}" deleted.`);
    } finally {
      setIsDeletingChat(false);
      setDeletingConv(null);
    }
  };

  // Clean Inline Message Editing handlers (strictly for messages sent by the active user; no delete)
  const handleStartEdit = (msg: ChatMessage) => {
    setEditingMessageId(msg.id);
    setEditingText(msg.text || '');
  };

  const handleCancelEdit = () => {
    setEditingMessageId(null);
    setEditingText('');
  };

  const handleSaveEdit = async (messageId: string) => {
    const trimmed = editingText.trim();
    if (!trimmed) {
      return; // Do not allow empty message text
    }

    const targetMsg = messages.find((m) => m.id === messageId);
    if (!targetMsg) {
      setEditingMessageId(null);
      return;
    }

    if (trimmed === (targetMsg.text || '').trim()) {
      setEditingMessageId(null);
      return;
    }

    setIsSavingEdit(true);
    const editedAtIso = new Date().toISOString();

    try {
      // 1. Instantly update messages state in memory
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id === messageId) {
            return {
              ...m,
              text: trimmed,
              is_edited: true,
              edited_at: editedAtIso,
            };
          }
          return m;
        })
      );

      // 2. Update active conversation and conversations list
      setConversations((prev) => {
        const updated = prev.map((c) => {
          if (c.id === activeConversation.id) {
            const updatedMsgs = c.messages.map((m) => {
              if (m.id === messageId) {
                return {
                  ...m,
                  text: trimmed,
                  is_edited: true,
                  edited_at: editedAtIso,
                };
              }
              return m;
            });
            const lastMsg = updatedMsgs[updatedMsgs.length - 1];
            return {
              ...c,
              messages: updatedMsgs,
              lastMessage: lastMsg?.id === messageId ? trimmed : c.lastMessage,
            };
          }
          return c;
        });

        try {
          localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
          const currVId = visitorIdRef.current || getStoredVisitorId();
          if (!isOwner && currVId) {
            localStorage.setItem(`fesline_visitor_chat_${currVId}`, JSON.stringify(updated));
          }
        } catch {}

        return updated;
      });

      // 3. Serialize and save to Supabase cloud database
      const serialized = (targetMsg.attachments?.length || targetMsg.voiceNote || targetMsg.replyTo)
        ? serializeMessagePayload({
            text: trimmed,
            attachments: targetMsg.attachments,
            voiceNote: targetMsg.voiceNote,
            replyTo: targetMsg.replyTo,
          })
        : trimmed;

      await updateMessageInSupabase(messageId, serialized, activeConversation.id).catch((dbErr) => {
        console.warn('[Supabase edit message error]:', dbErr);
      });

      // 4. Update local server API endpoint if active
      fetch(`/api/chats/${activeConversation.id}/messages/${messageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: trimmed, content: serialized }),
      }).catch(() => {});

      window.dispatchEvent(new CustomEvent('fesline_chats_updated'));
      setShowMailNotice('Message edited.');
    } catch (err) {
      console.warn('Error saving inline message edit:', err);
    } finally {
      setIsSavingEdit(false);
      setEditingMessageId(null);
      setEditingText('');
    }
  };

  // Owner creates a new conversation manually
  const handleCreateNewConversation = () => {
    const nextIndex = conversations.length + 1;
    const newConv: Conversation = {
      id: `conv-${Date.now()}`,
      defaultLabel: `Messenger ${nextIndex}`,
      customName: '',
      roleOrCompany: 'Engineering Inquiry',
      avatarColor: [
        'bg-teal-600',
        'bg-purple-600',
        'bg-rose-600',
        'bg-sky-600',
        'bg-amber-600'
      ][nextIndex % 5],
      unread: false,
      important: false,
      messages: []
    };

    setConversations((prev) => [newConv, ...prev]);
    setActiveOwnerConvId(newConv.id);
    setIsMobileListOpen(false);
    setIsOwnerChatSelected(true);
  };

  // Open Rename Modal (Owner only)
  const handleOpenRenameModal = (conv: Conversation, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setEditingConv(conv);
    setEditNameInput(conv.customName || conv.defaultLabel);
    setEditRoleInput(conv.roleOrCompany || '');
  };

  // Save Renamed Contact
  const handleSaveContactName = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingConv) return;
    const trimmed = editNameInput.trim();
    const trimmedRole = editRoleInput.trim();
    const targetId = editingConv.id;
    setConversations((prev) => {
      const updated = prev.map((c) => {
        if (c.id === targetId) {
          return {
            ...c,
            customName: trimmed.length > 0 ? trimmed : undefined,
            roleOrCompany: trimmedRole,
          };
        }
        return c;
      });
      try {
        localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
      } catch {}
      return updated;
    });

    const canonicalId = targetId.startsWith('conv_') ? targetId : `conv_${targetId}`;
    resilientSupabaseUpsert(
      'conversations',
      {
        id: canonicalId,
        custom_name: trimmed,
        role_or_company: trimmedRole,
        updated_at: new Date().toISOString(),
      },
      'id'
    ).catch((err) => {
      console.warn('[Conversation Rename Persist Note]:', err);
    });
    setEditingConv(null);
  };

  // Visitor clears their chat screen
  const handleVisitorClearChat = () => {
    const oldVisitorId = visitorId;
    setMessages([]);
    setConversations([]);

    if (!isVisitorLoggedIn || !oldVisitorId) {
      try {
        localStorage.removeItem('visitor_id');
        localStorage.removeItem('conversation_id');
        localStorage.removeItem(STORAGE_KEY_VISITOR_ID);
        localStorage.removeItem('fesline_current_conversation_id');
        localStorage.removeItem('fesline_visitor_access_key');
      } catch {}
      setVisitorId('');
      setConversationId('');
      setHasInChatAuth(false);
      setIsVisitorClearModalOpen(false);
      setShowMailNotice('Chat screen cleared. Log in to start messaging.');
      return;
    }

    try {
      localStorage.removeItem(`fesline_visitor_chat_${oldVisitorId}`);
    } catch {}
    setIsVisitorClearModalOpen(false);
    setShowMailNotice('Chat cleared on your screen. Your previous messages remain delivered to Festus.');
  };

  const handleOwnerLogout = () => {
    setOwner(false);
    setShowMailNotice('Logged out of Owner Mode. Switched to public visitor view.');
  };

  // Visitor updates their messaging profile or creates a brand-new email-backed account
  const handleSaveVisitorProfile = async (
    updated: VisitorMessagingProfile,
    accessKey: string,
    isNewAccount = false
  ) => {
    const isSameLoggedInSession = !isNewAccount && isVisitorLoggedIn && accessKey === visitorId;
    if (!isSameLoggedInSession) {
      setMessages([]);
    }
    setVisitorProfile(updated);
    setVisitorId(accessKey);
    const targetConvId = `conv_${accessKey}`;
    setConversationId(targetConvId);
    setHasInChatAuth(true);
    setLoginTooltipVisible(false);
    setIsLoginRequiredPopupOpen(false);

    // Overwrite localStorage with the visitor keys
    try {
      localStorage.setItem('visitor_id', accessKey);
      localStorage.setItem('conversation_id', targetConvId);
      localStorage.setItem(`fesline_inchat_auth_${accessKey}`, '1');
      localStorage.setItem('display_name', updated.name);
      localStorage.setItem('visitor_email', updated.email || '');
      localStorage.setItem('avatar_url', updated.avatarUrl || '');
      localStorage.setItem('role_subject', updated.roleOrCompany || '');
      localStorage.setItem('visitor_profile', JSON.stringify(updated));
      localStorage.setItem(STORAGE_KEY_VISITOR_PROFILE, JSON.stringify(updated));
      localStorage.setItem('fesline_visitor_access_key', accessKey);
      localStorage.setItem('fesline_current_visitor_id', accessKey);
      localStorage.setItem('fesline_current_conversation_id', targetConvId);
      if (!isSameLoggedInSession) {
        localStorage.removeItem(`fesline_visitor_chat_${accessKey}`);
      }
    } catch {}

    const updatedConvMetadata = {
      defaultLabel: updated.name || 'User',
      customName: updated.name || '',
      visitorName: updated.name || '',
      avatarUrl: updated.avatarUrl || '',
      roleOrCompany: updated.roleOrCompany || '',
      avatarColor: updated.avatarColor || 'bg-slate-700',
    };

    if (!isSameLoggedInSession) {
      const freshConv: Conversation = {
        id: targetConvId,
        visitorId: accessKey,
        ...updatedConvMetadata,
        unread: false,
        important: false,
        messages: [],
        lastMessage: '',
        lastTimestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };

      setConversations([freshConv]);
      try {
        localStorage.setItem(`fesline_visitor_chat_${accessKey}`, JSON.stringify([freshConv]));
      } catch {}
    } else {
      setConversations((prev) =>
        prev.map((c) => (c.id === targetConvId || c.visitorId === accessKey ? { ...c, ...updatedConvMetadata } : c))
      );
    }

    // Create/refresh row in public.conversations for the Owner Panel
    try {
      const ownerId = await getOrFetchOwnerId();
      await supabase.from('conversations').upsert({
        id: targetConvId,
        visitor_id: accessKey,
        owner_id: ownerId,
        last_message: isSameLoggedInSession ? (activeConversation?.lastMessage || '') : '',
        last_message_at: new Date().toISOString(),
        unread_count: 0,
      }, { onConflict: 'id' });
    } catch (insertConvErr) {
      console.warn('[Supabase Insert Conversation Notice]:', insertConvErr);
    }

    // Save visitor profile to Supabase (includes optional email cleanly)
    try {
      await saveVisitorProfileToSupabase({
        visitor_id: accessKey,
        display_name: updated.name,
        role_subject: updated.roleOrCompany || 'Visitor Direct Chat',
        avatar_url: updated.avatarUrl || '',
        avatar_color: updated.avatarColor || 'bg-slate-700',
        email: updated.email || undefined,
      });
    } catch (err) {
      console.error('[Supabase Save Visitor Profile Error]:', err);
    }

    // Sync to backend on localhost
    if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
      try {
        await fetch('/api/chats/visitor-profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            visitorId: accessKey,
            name: updated.name,
            avatarUrl: updated.avatarUrl,
            roleOrCompany: updated.roleOrCompany,
          }),
        });
      } catch {}
    }

    try {
      broadcastSupabaseChatMessage({ event: 'visitor_profile_updated', visitorId: accessKey, profile: updated });
    } catch {}
    setShowMailNotice(
      isSameLoggedInSession
        ? 'Profile updated!'
        : `Account ready! Save your Login ID: ${accessKey}`
    );
  };

  // Send voice note between owner and visitor
  const sendVoiceNoteMessage = async (audioUrl: string, duration: number) => {
    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const voiceData: VoiceNoteData = {
      url: audioUrl,
      duration,
    };

    isUserScrolledUpRef.current = false;
    setIsUserScrolledUp(false);
    setTimeout(() => scrollToBottom('smooth', true), 30);

    const currentReply = replyingTo ? { ...replyingTo } : undefined;
    if (currentReply) setReplyingTo(null);

    if (isOwner) {
      const targetOwnerConvId = (activeConversation.id && activeConversation.id !== 'inbox-empty') ? activeConversation.id : (activeOwnerConvId || conversations[0]?.id || 'inbox-empty');
      const targetVisitorId = activeConversation.visitorId || targetOwnerConvId.replace(/^conv_/, '');

      const nowIso = new Date().toISOString();
      const festusMsg: ChatMessage = {
        id: generateMessageId(),
        sender: 'festus',
        sender_id: resolvedOwnerId,
        receiver_id: targetVisitorId,
        conversation_id: targetOwnerConvId,
        text: '',
        timestamp: timeStr,
        status: 'unseen',
        voiceNote: voiceData,
        replyTo: currentReply,
        created_at: nowIso,
      };

      // 1. Live Message Appending & Chronological Interleaving:
      setMessages((prev) => {
        if (prev.some((m) => m.id === festusMsg.id)) return prev;
        const updated = [...prev, festusMsg];
        return updated.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      });

      setConversations((prev) => {
        const updated = prev.map((c) => {
          if (c.id === targetOwnerConvId) {
            const nextMsgs = [...c.messages, festusMsg];
            nextMsgs.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
            return {
              ...c,
              unread: false,
              messages: nextMsgs,
              lastMessage: `🎤 Voice note (${formatDuration(duration)})`,
              lastTimestamp: timeStr,
              lastMessageAtIso: nowIso,
            };
          }
          return c;
        });
        try {
          localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
        } catch {}
        return updated;
      });

      try {
        setDbWriteError(null);
        await saveMessageAndConversationToSupabase({
          conversationId: targetOwnerConvId,
          visitorId: targetVisitorId,
          message: festusMsg,
          conversationMetadata: {
            defaultLabel: activeConversation.defaultLabel,
            customName: activeConversation.customName,
            visitorName: activeConversation.visitorName,
            avatarUrl: activeConversation.avatarUrl,
            roleOrCompany: activeConversation.roleOrCompany,
          },
        });
        try {
          broadcastSupabaseChatMessage({ conversationId: targetOwnerConvId, message: festusMsg });
        } catch (err) {
          console.error('Supabase broadcast error:', err);
        }

        // Secondary background push to local dev server only when on localhost
        if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
          fetch('/api/chats/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              conversationId: targetOwnerConvId,
              message: festusMsg,
              conversationMetadata: {
                defaultLabel: activeConversation.defaultLabel,
                customName: activeConversation.customName,
                visitorName: activeConversation.visitorName,
                avatarUrl: activeConversation.avatarUrl,
                roleOrCompany: activeConversation.roleOrCompany,
              },
            }),
          }).catch(() => {});
        }
      } catch (err: any) {
        console.error('[Supabase Owner Voice Note Save Error]:', err);
        setDbWriteError(`Owner Voice Note Error: ${err?.message || 'Failed to save to database.'}`);
        setTimeout(() => setDbWriteError(null), 6000);
      }
    } else {
      // Require authenticated visitor session before sending voice note
      if (!isVisitorLoggedIn || !visitorId) {
        setIsLoginRequiredPopupOpen(true);
        return;
      }
      const currentVisitorId = visitorId;
      const currentConvId = conversationId || `conv_${currentVisitorId}`;
      if (currentConvId !== conversationId) {
        setConversationId(currentConvId);
      }

      const nowIso = new Date().toISOString();
      const visitorMsg: ChatMessage = {
        id: generateMessageId(),
        sender: 'visitor',
        sender_id: currentVisitorId,
        receiver_id: resolvedOwnerId,
        conversation_id: currentConvId,
        text: '',
        timestamp: timeStr,
        status: 'unseen',
        voiceNote: voiceData,
        replyTo: currentReply,
        created_at: nowIso,
      };

      // 1. Live Message Appending & Chronological Interleaving:
      setMessages((prev) => {
        if (prev.some((m) => m.id === visitorMsg.id)) return prev;
        const updated = [...prev, visitorMsg];
        return updated.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      });

      setConversations((prev) => {
        const existingIdx = prev.findIndex((c) => c.id === currentConvId || c.id === currentVisitorId);
        let updated: Conversation[];
        if (existingIdx >= 0) {
          updated = prev.map((c, idx) => {
            if (idx === existingIdx) {
              const nextMsgs = [...c.messages, visitorMsg];
              nextMsgs.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
              return {
                ...c,
                id: currentConvId,
                unread: true,
                messages: nextMsgs,
                lastMessage: `🎤 Voice note (${formatDuration(duration)})`,
                lastTimestamp: timeStr,
                lastMessageAtIso: nowIso,
              };
            }
            return c;
          });
        } else {
          const nextIndex = prev.length + 1;
          const newVisitorRecord: Conversation = {
            id: currentConvId,
            defaultLabel: visitorProfile.name || `Messenger ${nextIndex}`,
            customName: visitorProfile.name || '',
            visitorName: visitorProfile.name || '',
            avatarUrl: visitorProfile.avatarUrl || '',
            roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
            avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
            unread: true,
            important: false,
            messages: [visitorMsg],
            lastMessage: `🎤 Voice note (${formatDuration(duration)})`,
            lastTimestamp: timeStr,
            lastMessageAtIso: nowIso,
          };
          updated = [newVisitorRecord, ...prev];
        }
        try {
          localStorage.setItem(`fesline_visitor_chat_${currentVisitorId}`, JSON.stringify(updated));
        } catch {}
        return updated;
      });

      // Supabase send operation: primary persistent cloud database pipeline
      try {
        setDbWriteError(null);
        await saveMessageAndConversationToSupabase({
          conversationId: currentConvId,
          visitorId: currentVisitorId,
          message: visitorMsg,
          conversationMetadata: {
            defaultLabel: visitorProfile.name || 'Direct Message',
            customName: visitorProfile.name || '',
            visitorName: visitorProfile.name || '',
            avatarUrl: visitorProfile.avatarUrl || '',
            roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
            avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
          },
        });
        // Broadcast is already dispatched instantly inside saveMessageAndConversationToSupabase
        // Secondary background push to local dev server only when on localhost
        if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
          fetch('/api/chats/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              conversationId: currentConvId,
              message: visitorMsg,
              conversationMetadata: {
                defaultLabel: visitorProfile.name || 'Direct Message',
                customName: visitorProfile.name || '',
                visitorName: visitorProfile.name || '',
                avatarUrl: visitorProfile.avatarUrl || '',
                roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
                avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
              },
            }),
          }).catch(() => {});
        }
      } catch (err: any) {
        console.error('[Supabase Visitor Voice Note Save Error]:', err);
        const errDetail = err?.message || 'Database write failed. Check your network or RLS configuration.';
        setDbWriteError(`Voice Note Delivery Notice: ${errDetail}`);
        setTimeout(() => setDbWriteError(null), 6000);
      }
    }
  };

  // Start physical microphone recording (Universal WAV format compatible with all iOS Safari and Android browsers)
  const startVoiceRecording = async () => {
    if (!isOwner && !isVisitorLoggedIn) {
      setIsLoginRequiredPopupOpen(true);
      return;
    }
    if (isRecording) return;
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setShowMailNotice('Microphone access is not supported by this browser environment. You can use the Demo Audio button.');
        return;
      }

      const recorder = new UniversalAudioRecorder();
      universalRecorderRef.current = recorder;
      await recorder.start();

      setIsRecording(true);
      setRecordingSeconds(0);

      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } catch (err: any) {
      console.warn('Microphone recording error:', err);
      setShowMailNotice(
        err?.name === 'NotAllowedError'
          ? 'Microphone permission denied in browser. Click "Audio Memo" to test voice notes.'
          : `Microphone unavailable: ${err?.message || 'Permission denied'}`
      );
    }
  };

  const cancelVoiceRecording = () => {
    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
    if (universalRecorderRef.current) {
      universalRecorderRef.current.cancel();
      universalRecorderRef.current = null;
    }
    if (recordingStreamRef.current) {
      recordingStreamRef.current.getTracks().forEach((t) => t.stop());
    }
    setIsRecording(false);
    setRecordingSeconds(0);
  };

  const stopAndSendVoiceRecording = async () => {
    if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
    setIsRecording(false);

    if (universalRecorderRef.current) {
      try {
        const { url, duration, blob } = await universalRecorderRef.current.stop();
        universalRecorderRef.current = null;
        setRecordingSeconds(0);
        let finalUrl = url;
        if (blob) {
          try {
            const uploadRes = await uploadChatFileToMaterialsBucket(blob, `voicenote_${Date.now()}.wav`, 'voicenotes');
            if (uploadRes?.url) {
              finalUrl = uploadRes.url;
            }
          } catch (uploadErr) {
            console.warn('[Materials bucket voicenote upload notice]:', uploadErr);
          }
        }
        await sendVoiceNoteMessage(finalUrl, duration);
      } catch (err: any) {
        console.warn('Failed to encode voice note:', err);
        setRecordingSeconds(0);
      }
    }
  };

  // Send message
  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputMessage.trim() && attachedFiles.length === 0) return;

    // Require visitor to log in / create an account before sending a message
    if (!isOwner && !isVisitorLoggedIn) {
      setIsLoginRequiredPopupOpen(true);
      return;
    }

    const timeStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const currentText = inputMessage.trim();
    const currentAttachments = [...attachedFiles];
    const currentReply = replyingTo ? { ...replyingTo } : undefined;

    // Optimistic UI clear: wipe input box, reply quote, and attachment tray in 0ms for instant feedback
    currentAttachments.forEach((att) => {
      pendingR2CleanupRef.current.delete(att.id);
    });
    updateInputMessage('');
    setAttachedFiles([]);
    setReplyingTo(null);
    isUserScrolledUpRef.current = false;
    setIsUserScrolledUp(false);
    setTimeout(() => scrollToBottom('smooth', true), 20);

    if (isOwner) {
      // 1. OWNER SENDS REAL REPLY (Reuses existing conversation_id, never creates duplicate conversations)
      const targetOwnerConvId = (activeConversation.id && activeConversation.id !== 'inbox-empty') ? activeConversation.id : (activeOwnerConvId || conversations[0]?.id || 'inbox-empty');
      const targetVisitorId = activeConversation.visitorId || targetOwnerConvId.replace(/^conv_/, '');

      const nowIso = new Date().toISOString();
      const festusMsg: ChatMessage = {
        id: generateMessageId(),
        sender: 'festus',
        sender_id: resolvedOwnerId,
        receiver_id: targetVisitorId,
        conversation_id: targetOwnerConvId,
        text: currentText,
        timestamp: timeStr,
        status: 'unseen',
        attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
        replyTo: currentReply,
        created_at: nowIso,
      };

      setMessages((prev) => {
        if (prev.some((m) => m.id === festusMsg.id)) return prev;
        const updated = [...prev, festusMsg];
        return updated.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      });

      setConversations((prev) => {
        const updated = prev.map((c) => {
          if (c.id === targetOwnerConvId) {
            const nextMsgs = [...c.messages, festusMsg];
            nextMsgs.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
            return {
              ...c,
              unread: false,
              messages: nextMsgs,
              lastMessage: currentText || (currentAttachments.length > 0 ? `📎 ${currentAttachments[0].name}` : 'File sent'),
              lastTimestamp: timeStr,
              lastMessageAtIso: nowIso,
            };
          }
          return c;
        });
        try {
          localStorage.setItem(STORAGE_KEY_CHATS, JSON.stringify(updated));
        } catch {}
        return updated;
      });

      try {
        setDbWriteError(null);
        await saveMessageAndConversationToSupabase({
          conversationId: targetOwnerConvId,
          visitorId: targetVisitorId,
          message: festusMsg,
          conversationMetadata: {
            defaultLabel: activeConversation.defaultLabel,
            customName: activeConversation.customName,
            visitorName: activeConversation.visitorName,
            avatarUrl: activeConversation.avatarUrl,
            roleOrCompany: activeConversation.roleOrCompany,
          },
        });

        // Secondary background push to local dev server only when on localhost
        if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
          fetch('/api/chats/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              conversationId: targetOwnerConvId,
              message: festusMsg,
              conversationMetadata: {
                defaultLabel: activeConversation.defaultLabel,
                customName: activeConversation.customName,
                visitorName: activeConversation.visitorName,
                avatarUrl: activeConversation.avatarUrl,
                roleOrCompany: activeConversation.roleOrCompany,
              }
            }),
          }).catch(() => {});
        }
      } catch (err: any) {
        console.error('[Supabase Owner Message Save Error]:', err);
        setDbWriteError(`Owner Message Persistence Warning: ${err?.message || 'Failed to save to database.'}`);
        setTimeout(() => setDbWriteError(null), 6000);
      }
    } else {
      const currentVisitorId = visitorId;
      const currentConvId = conversationId || `conv_${currentVisitorId}`;
      if (currentConvId !== conversationId) {
        setConversationId(currentConvId);
      }

      const nowIso = new Date().toISOString();
      const visitorMsg: ChatMessage = {
        id: generateMessageId(),
        sender: 'visitor',
        sender_id: currentVisitorId,
        receiver_id: resolvedOwnerId,
        conversation_id: currentConvId,
        text: currentText,
        timestamp: timeStr,
        status: 'unseen', // Unseen until owner logs in and opens it
        attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
        replyTo: currentReply,
        created_at: nowIso,
      };

      // 1. Live Message Appending & Chronological Interleaving:
      // Combine previous and new messages, deduplicate, and strictly re-sort chronologically
      setMessages((prev) => {
        if (prev.some((m) => m.id === visitorMsg.id)) return prev;
        const updated = [...prev, visitorMsg];
        return updated.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      });

      // Record this message into master conversations database
      setConversations((prev) => {
        const existingIdx = prev.findIndex((c) => c.id === currentConvId || c.id === currentVisitorId);
        let updated: Conversation[];
        if (existingIdx >= 0) {
          updated = prev.map((c, idx) => {
            if (idx === existingIdx) {
              const nextMsgs = [...c.messages, visitorMsg];
              nextMsgs.sort((a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
              const uConv = {
                ...c,
                id: currentConvId,
                unread: true,
                messages: nextMsgs,
                lastMessage: currentText || (currentAttachments.length > 0 ? `📎 ${currentAttachments[0].name}` : 'File sent'),
                lastTimestamp: timeStr,
                lastMessageAtIso: nowIso,
              };
              return uConv;
            }
            return c;
          });
        } else {
          const nextIndex = prev.length + 1;
          const newVisitorRecord: Conversation = {
            id: currentConvId,
            defaultLabel: visitorProfile.name || `Messenger ${nextIndex}`,
            customName: visitorProfile.name || '',
            visitorName: visitorProfile.name || '',
            avatarUrl: visitorProfile.avatarUrl || '',
            roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
            avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
            unread: true,
            important: false,
            messages: [visitorMsg],
            lastMessage: currentText || 'New visitor message',
            lastTimestamp: timeStr,
            lastMessageAtIso: nowIso,
          };
          updated = [newVisitorRecord, ...prev];
        }
        try {
          localStorage.setItem(`fesline_visitor_chat_${currentVisitorId}`, JSON.stringify(updated));
        } catch {}
        return updated;
      });

      // 1. PERSISTENCE & DATABASE WRITE ENSURANCE (Fix Disappearing Visitor Messages):
      // Executes sequential database pipeline upon sending a message:
      // a. Check/Upsert public.visitor_profiles matching visitor_id
      // b. Check/Upsert public.conversations matching conversation_id
      // c. Execute supabase.from('messages').insert([...])
      // Add error handling (try/catch) to alert the UI if a network or RLS permission error blocks insert
      try {
        setDbWriteError(null);
        await saveMessageAndConversationToSupabase({
          conversationId: currentConvId,
          visitorId: currentVisitorId,
          message: visitorMsg,
          conversationMetadata: {
            defaultLabel: visitorProfile.name || 'Direct Message',
            customName: visitorProfile.name || '',
            visitorName: visitorProfile.name || '',
            avatarUrl: visitorProfile.avatarUrl || '',
            roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
            avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
          },
        });

        // Broadcast is already dispatched instantly inside saveMessageAndConversationToSupabase
        // Secondary background push to local dev server only when on localhost
        if (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')) {
          fetch('/api/chats/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              conversationId: currentConvId,
              message: visitorMsg,
              conversationMetadata: {
                defaultLabel: visitorProfile.name || 'Direct Message',
                customName: visitorProfile.name || '',
                visitorName: visitorProfile.name || '',
                avatarUrl: visitorProfile.avatarUrl || '',
                roleOrCompany: visitorProfile.roleOrCompany || 'Visitor Direct Chat',
                avatarColor: visitorProfile.avatarColor || 'bg-slate-700',
              }
            }),
          }).catch(() => {});
        }
      } catch (err: any) {
        console.error('[Supabase Send Message Error]:', err);
        const errDetail = err?.message || 'Database write blocked by network or RLS permission error.';
        setDbWriteError(`Message Delivery Warning: ${errDetail}. Check Supabase connectivity.`);
        setTimeout(() => setDbWriteError(null), 6000);
      }
    }
  };

  // File Upload Attachment (Videos & files >= 1 MB route directly to private Cloudflare R2; smaller files keep Supabase Storage)
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    if (!isOwner && !isVisitorLoggedIn) {
      e.currentTarget.value = '';
      setIsLoginRequiredPopupOpen(true);
      return;
    }

    const MAX_R2_CHAT_UPLOAD_BYTES = 200 * 1024 * 1024;
    const rawFiles = Array.from(files);
    e.currentTarget.value = '';

    const validFiles: File[] = [];
    const skippedNames: string[] = [];
    for (const f of rawFiles) {
      if (f.size === 0 || f.size > MAX_R2_CHAT_UPLOAD_BYTES) {
        skippedNames.push(f.size === 0 ? `${f.name} (empty)` : `${f.name} (>200 MB)`);
      } else {
        validFiles.push(f);
      }
    }

    if (skippedNames.length > 0) {
      setDbWriteError(`Skipped file(s): ${skippedNames.join(', ')}`);
      setTimeout(() => setDbWriteError(null), 5000);
    }
    if (validFiles.length === 0) return;

    const targetConvId = isOwner
      ? (activeOwnerConvIdRef.current || activeConversation?.id || '')
      : (conversationIdRef.current || myDeterministicConvId || '');

    const dataUrlToBlobSync = (dataUrl: string): Blob | null => {
      try {
        const commaIdx = dataUrl.indexOf(',');
        if (commaIdx === -1) return null;
        const meta = dataUrl.slice(0, commaIdx);
        const mimeMatch = meta.match(/data:([^;]+);base64/);
        const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const binStr = atob(dataUrl.slice(commaIdx + 1));
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }
        return new Blob([bytes], { type: mime });
      } catch {
        return null;
      }
    };

    setIsUploadingAttachment(true);
    try {
      const uploadedAttachments = await Promise.all(
        validFiles.map(async (file): Promise<ChatAttachment> => {
          const extension = file.name.split('.').pop()?.toLowerCase() || '';
          const fileIsVideo = isVideoFile(file, file.name);
          let type: ChatAttachment['type'] = 'doc';
          if (fileIsVideo) type = 'video';
          else if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg'].includes(extension)) type = 'image';
          else if (['pdf'].includes(extension)) type = 'pdf';
          else if (['step', 'stp', 'sldprt', 'iges', 'dwg', 'dxf', 'stl'].includes(extension)) type = 'cad';

          const sizeKb = (file.size / 1024).toFixed(1);
          const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
          const sizeFormatted = file.size > 1024 * 1024 ? `${sizeMb} MB` : `${sizeKb} KB`;
          const attId = `att-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;

          // Automatic private Cloudflare R2 routing for ANY video or ANY file >= 1 MB
          if (targetConvId && shouldRouteToR2(file, file.name)) {
            const subFolder = fileIsVideo ? 'videos' : type === 'image' ? 'images' : 'files';
            const r2Res = await uploadFileDirectToR2({
              section: 'messages',
              file,
              fileName: file.name,
              conversationId: targetConvId,
              subFolder,
            });
            pendingR2CleanupRef.current.set(attId, {
              metadata: r2Res.metadata,
              cleanupToken: r2Res.cleanupToken,
            });
            void recordR2MediaObjectInSupabase({
              section: 'messages',
              entityId: targetConvId,
              fileName: file.name,
              publicUrl: null, // Strictly private — never store public URL for messages/
              metadata: r2Res.metadata,
            });
            return {
              id: attId,
              name: file.name,
              size: sizeFormatted,
              type,
              storage_provider: 'cloudflare_r2',
              bucket_name: r2Res.metadata.bucket_name,
              bucket_key: r2Res.metadata.bucket_key,
              mime_type: r2Res.metadata.mime_type,
              size_bytes: r2Res.metadata.size_bytes,
              visibility: 'private',
              owner_id: r2Res.metadata.owner_id,
              upload_status: r2Res.metadata.upload_status,
              r2AccessToken: r2Res.accessToken,
            };
          }

          let url = '';
          try {
            if (type === 'image') {
              const compressedDataUrl = await compressImage(file, 1200, 0.85);
              try {
                const uploadTarget = dataUrlToBlobSync(compressedDataUrl) || file;
                const uploadRes = await uploadChatFileToMaterialsBucket(uploadTarget, file.name, 'images');
                url = uploadRes?.url || compressedDataUrl;
              } catch {
                url = compressedDataUrl;
              }
            } else {
              try {
                const uploadRes = await uploadChatFileToMaterialsBucket(file, file.name, 'files');
                url = uploadRes?.url || '';
              } catch {}
              if (!url) {
                url = await new Promise<string>((resolve) => {
                  const reader = new FileReader();
                  reader.onload = (ev) => resolve((ev.target?.result as string) || '');
                  reader.onerror = () => resolve('');
                  reader.readAsDataURL(file);
                });
              }
            }
          } catch {
            url = await new Promise<string>((resolve) => {
              const reader = new FileReader();
              reader.onload = (ev) => resolve((ev.target?.result as string) || '');
              reader.onerror = () => resolve('');
              reader.readAsDataURL(file);
            });
          }

          return {
            id: attId,
            name: file.name,
            size: sizeFormatted,
            type,
            url: url || undefined,
          };
        })
      );

      setAttachedFiles((prev) => [...prev, ...uploadedAttachments]);
    } catch (uploadErr: any) {
      setDbWriteError(uploadErr?.message || 'Attachment upload failed. Please retry.');
      setTimeout(() => setDbWriteError(null), 6000);
    } finally {
      setIsUploadingAttachment(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemoveAttachment = (id: string) => {
    const pendingR2 = pendingR2CleanupRef.current.get(id);
    if (pendingR2) {
      pendingR2CleanupRef.current.delete(id);
      void cleanupOrphanedR2Object(pendingR2);
    }
    setAttachedFiles((prev) => prev.filter((a) => a.id !== id));
  };

  const handleQuickTopicChip = (chip: string) => {
    setInputMessage(chip);
  };

  // Deduplicated & Filtered Conversations for Owner (each visitor e.g. Billy, DavidG appears exactly ONCE)
  const filteredConversations = useMemo(() => {
    const dedupedMap = new Map<string, Conversation>();

    for (const c of conversations) {
      if (!c || !c.id) continue;
      const hasContent = (c.messages && c.messages.length > 0) || Boolean(c.lastMessage);
      if (!hasContent) continue;
      if (sidebarFilter === 'important' && !c.important) continue;
      if (sidebarFilter === 'unread' && !c.unread) continue;

      // Unique deduplication key per visitor
      const normalizedKey = (c.visitorName && c.visitorName !== 'Visitor')
        ? c.visitorName.trim().toLowerCase()
        : (c.id.startsWith('conv_') ? c.id.replace(/^conv_/, '') : c.id);

      const existing = dedupedMap.get(normalizedKey);
      if (!existing) {
        dedupedMap.set(normalizedKey, c);
      } else {
        // Merge messages and preserve the most recent timestamp and details
        const msgMap = new Map<string, ChatMessage>();
        for (const m of existing.messages || []) if (m && m.id) msgMap.set(m.id, m);
        for (const m of c.messages || []) if (m && m.id) msgMap.set(m.id, m);
        const mergedMsgs = Array.from(msgMap.values());
        mergedMsgs.sort((a, b) => {
          const tA = (a as any).created_at ? new Date((a as any).created_at).getTime() : 0;
          const tB = (b as any).created_at ? new Date((b as any).created_at).getTime() : 0;
          return tA - tB;
        });

        const timeExisting = getConvSortMs(existing);
        const timeC = getConvSortMs(c);
        const isCNewer = timeC >= timeExisting;
        const latestIso =
          (isCNewer ? c.lastMessageAtIso : existing.lastMessageAtIso) ||
          mergedMsgs[mergedMsgs.length - 1]?.created_at ||
          existing.lastMessageAtIso ||
          c.lastMessageAtIso;

        dedupedMap.set(normalizedKey, {
          ...(isCNewer ? c : existing),
          visitorName: c.visitorName || existing.visitorName || c.customName || existing.customName || 'Visitor',
          customName: c.customName || existing.customName || c.visitorName || existing.visitorName || '',
          avatarUrl: c.avatarUrl || existing.avatarUrl || '',
          roleOrCompany: c.roleOrCompany || existing.roleOrCompany || 'Visitor Inquiry',
          messages: mergedMsgs,
          lastMessageAtIso: latestIso,
          unread: existing.unread || c.unread,
          important: existing.important || c.important,
        });
      }
    }

    const list = Array.from(dedupedMap.values());
    list.sort((a, b) => getConvSortMs(b) - getConvSortMs(a));

    return list;
  }, [conversations, sidebarFilter]);

  // Search Results
  const searchResults = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const q = searchQuery.toLowerCase();
    const results: {
      convId: string;
      convName: string;
      message: ChatMessage;
      matchedAttachment?: ChatAttachment;
    }[] = [];

    const scopeConversations = isOwner ? conversations : [activeConversation];

    scopeConversations.forEach((c) => {
      const displayName = c.customName || c.defaultLabel;
      c.messages.forEach((m) => {
        const textMatches = m.text.toLowerCase().includes(q);
        const attachmentMatches = m.attachments?.find((att) => att.name.toLowerCase().includes(q));

        if (searchFilterType === 'all') {
          if (textMatches) results.push({ convId: c.id, convName: displayName, message: m });
          else if (attachmentMatches) results.push({ convId: c.id, convName: displayName, message: m, matchedAttachment: attachmentMatches });
        } else if (searchFilterType === 'messages' && textMatches) {
          results.push({ convId: c.id, convName: displayName, message: m });
        } else if (searchFilterType === 'files' && attachmentMatches) {
          results.push({ convId: c.id, convName: displayName, message: m, matchedAttachment: attachmentMatches });
        }
      });
    });

    return results;
  }, [conversations, activeConversation, isOwner, searchQuery, searchFilterType]);

  // Avatar Size style map
  const avatarSizeClass = {
    sm: 'w-7 h-7',
    md: 'w-8.5 h-8.5',
    lg: 'w-10 h-10'
  }[headerAvatarSize];

  return (
    <div id="messaging" className="w-full h-full flex flex-col bg-[#dce1e8] p-0 font-sans selection:bg-cyan-200 overflow-hidden">
      <div className="w-full flex-1 flex flex-col h-full bg-[#dce1e8] overflow-hidden">

        {/* TOP NOTICE TOAST */}
        {showMailNotice && (
          <div className="mx-4 mt-2 p-3 rounded-xl bg-slate-900 text-white shadow-lg border border-cyan-500/50 flex items-center justify-between font-sans text-xs animate-fade-in shrink-0 z-30">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>{showMailNotice}</span>
            </div>
            <button
              onClick={() => setShowMailNotice(null)}
              className="text-slate-400 hover:text-white p-1 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* DATABASE WRITE ERROR / RLS ALERT */}
        {dbWriteError && (
          <div className="mx-4 mt-2 p-3 rounded-xl bg-rose-950 text-rose-100 shadow-xl border border-rose-500/60 flex items-center justify-between font-sans text-xs animate-fade-in shrink-0 z-30">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span className="font-medium">{dbWriteError}</span>
            </div>
            <button
              onClick={() => setDbWriteError(null)}
              className="text-rose-300 hover:text-white p-1 cursor-pointer transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* ======================================================== */}
        {/* MESSAGING CONTAINER                                      */}
        {/* ======================================================== */}
        <div className="bg-[#dce1e8] flex flex-col flex-1 h-full overflow-hidden relative">
          
          <div className="flex-1 flex overflow-hidden relative h-full">

            {/* ==================================================== */}
            {/* LEFT SIDEBAR: VISIBLE ONLY TO OWNER (FESTUS)         */}
            {/* Shows all who messaged: Messenger 1, Messenger 2...  */}
            {/* With Delete, Rename, Star Important, Search & Filter */}
            {/* ==================================================== */}
            {isOwner && (
              <div
                className={`w-full md:w-80 lg:w-88 bg-[#edf2f8] border-r border-[#b8c6d4] flex flex-col shrink-0 z-20 transition-all duration-200 ${
                  isMobileListOpen ? 'absolute inset-0 md:relative md:flex' : 'hidden md:flex'
                }`}
              >
                {/* Sidebar Top Bar (matches site slate header) */}
                <div className="bg-[#243346] border-b border-[#1b2634] text-white px-3.5 py-2.5 flex items-center justify-between shadow-2xs shrink-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-bold text-sm tracking-wide truncate">Visitor Inquiries</span>
                    <span className="text-[10.5px] bg-white/15 border border-white/15 px-2 py-0.5 rounded-md font-mono tabular-nums">
                      {conversations.length}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={handleCreateNewConversation}
                      className="px-2 py-1 hover:bg-white/15 rounded-lg text-white border border-white/20 transition-colors cursor-pointer flex items-center gap-1 text-[11px] font-semibold whitespace-nowrap"
                      title="Start new conversation thread"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>New</span>
                    </button>
                    {isMobileListOpen && (
                      <button
                        onClick={() => setIsMobileListOpen(false)}
                        className="md:hidden p-1.5 hover:bg-white/15 rounded-lg text-white cursor-pointer"
                        title="Close drawer"
                        aria-label="Close drawer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Sidebar Filter Tabs: All | Starred | Unread */}
                <div className="flex items-center border-b border-[#b8c6d4] bg-[#e6ecf4] px-2 py-1.5 text-[11px] font-semibold text-slate-700 gap-1 shrink-0">
                  <button
                    onClick={() => setSidebarFilter('all')}
                    className={`flex-1 py-1 px-2 rounded-md text-center transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                      sidebarFilter === 'all'
                        ? 'bg-cyan-900 text-white font-bold shadow-2xs'
                        : 'hover:bg-white/80 text-slate-700'
                    }`}
                  >
                    All ({conversations.length})
                  </button>
                  <button
                    onClick={() => setSidebarFilter('important')}
                    className={`flex-1 py-1 px-2 rounded-md text-center transition-colors cursor-pointer flex items-center justify-center gap-1 whitespace-nowrap tabular-nums ${
                      sidebarFilter === 'important'
                        ? 'bg-cyan-900 text-white font-bold shadow-2xs'
                        : 'hover:bg-white/80 text-slate-700'
                    }`}
                  >
                    <Star className={`w-3 h-3 ${sidebarFilter === 'important' ? 'text-amber-300 fill-amber-300' : 'text-amber-600 fill-amber-500'}`} />
                    <span>{conversations.filter((c) => c.important).length}</span>
                  </button>
                  <button
                    onClick={() => setSidebarFilter('unread')}
                    className={`flex-1 py-1 px-2 rounded-md text-center transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                      sidebarFilter === 'unread'
                        ? 'bg-cyan-900 text-white font-bold shadow-2xs'
                        : 'hover:bg-white/80 text-slate-700'
                    }`}
                  >
                    Unread ({conversations.filter((c) => c.unread && c.messages && c.messages.length > 0).length})
                  </button>
                </div>

                {/* Sidebar Search Filter */}
                <div className="p-2 border-b border-[#b8c6d4] bg-[#edf2f8] shrink-0">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="Search visitors, keywords, files..."
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        if (e.target.value) setIsSearchOpen(true);
                      }}
                      className="w-full pl-8 pr-7 py-1.5 bg-white border border-[#b0bece] rounded-lg text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-cyan-800/35 focus:border-cyan-800 transition-all"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                        aria-label="Clear search"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Conversations List */}
                <div className="flex-1 overflow-y-auto bg-white divide-y divide-[#dce4ee]">
                  {filteredConversations.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500 space-y-1.5">
                      <MessageSquare className="w-6 h-6 text-slate-400 mx-auto" />
                      <p className="font-semibold text-slate-700">No visitor inquiries found</p>
                      <p className="text-[11px] text-slate-400">New visitor chats will appear here immediately.</p>
                    </div>
                  ) : (
                    filteredConversations.map((conv) => {
                      const isActive = conv.id === activeOwnerConvId;
                      const displayName = conv.visitorName || conv.customName || conv.defaultLabel;
                      const isRenamed = !!(conv.visitorName || conv.customName);
                      const lastMsg = conv.messages[conv.messages.length - 1];
                      const hasUnread = Boolean(conv.unread && conv.messages && conv.messages.length > 0 && !isActive);

                      return (
                        <div
                          key={conv.id}
                          onClick={() => handleSelectConversation(conv.id)}
                          className={`px-3 py-2.5 flex items-center gap-2.5 cursor-pointer transition-colors relative group select-none ${
                            isActive
                              ? 'bg-[#e6ecf4] shadow-[inset_3px_0_0_0_#164e63]'
                              : hasUnread
                              ? 'bg-cyan-50/45 hover:bg-[#edf2f8]'
                              : 'hover:bg-[#edf2f8]/80'
                          }`}
                        >
                          {/* Avatar */}
                          <div className="relative shrink-0">
                            <div
                              className={`relative w-9 h-9 rounded-full overflow-hidden ${conv.avatarColor || 'bg-[#243346]'} text-white font-bold text-xs flex items-center justify-center shadow-2xs uppercase border border-[#b8c6d4]`}
                            >
                              <span>{displayName.charAt(0)}</span>
                              {conv.avatarUrl && (
                                <img
                                  src={conv.avatarUrl}
                                  alt={displayName}
                                  loading="lazy"
                                  decoding="async"
                                  className="absolute inset-0 w-full h-full object-cover"
                                  onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }}
                                />
                              )}
                            </div>
                            {hasUnread && (
                              <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-cyan-800 border-2 border-white" />
                            )}
                          </div>

                          {/* Info */}
                          <div className="flex-1 min-w-0 space-y-0.5">
                            <div className="flex items-center justify-between gap-1.5">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className={`text-xs truncate ${hasUnread || isActive ? 'font-bold text-slate-950' : 'font-semibold text-slate-900'}`}>
                                  {displayName}
                                </span>
                                {!isRenamed && (
                                  <span className="text-[9.5px] text-slate-500 font-mono shrink-0">
                                    ({conv.defaultLabel})
                                  </span>
                                )}
                              </div>
                              <span className={`text-[10px] shrink-0 tabular-nums font-mono ${hasUnread ? 'text-cyan-900 font-bold' : 'text-slate-500'}`}>
                                {lastMsg?.timestamp || 'New'}
                              </span>
                            </div>

                            {/* Last Message Snippet */}
                            <div className="flex items-center justify-between gap-1.5 text-[11px]">
                              <span className={`truncate ${hasUnread ? 'text-slate-800 font-medium' : 'text-slate-600'}`}>
                                {lastMsg ? (
                                  lastMsg.sender === 'festus'
                                    ? `You: ${lastMsg.text || (lastMsg.voiceNote ? 'Voice note' : 'Attachment')}`
                                    : (lastMsg.text || (lastMsg.voiceNote ? 'Voice note' : 'Attachment'))
                                ) : (
                                  'Awaiting initial message'
                                )}
                              </span>

                              {/* Seen / Unseen Status Marker */}
                              {lastMsg && (
                                <span className="shrink-0">
                                  {lastMsg.status === 'seen' ? (
                                    <span className="text-cyan-900 font-bold text-[11px]" title="Seen">
                                      ✓✓
                                    </span>
                                  ) : (
                                    <span className="text-slate-400 font-bold text-[11px]" title="Delivered">
                                      ✓
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Action Buttons: Star Important, Rename, Delete */}
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={(e) => handleToggleImportant(conv.id, e)}
                              className={`p-1 rounded-md hover:bg-slate-200/80 transition-colors cursor-pointer ${
                                conv.important ? 'text-amber-500' : 'text-slate-400 opacity-70 group-hover:opacity-100 hover:text-amber-500'
                              }`}
                              title={conv.important ? 'Unstar inquiry' : 'Star as important'}
                              aria-label={conv.important ? 'Unstar inquiry' : 'Star as important'}
                            >
                              <Star className={`w-3.5 h-3.5 ${conv.important ? 'fill-amber-400' : ''}`} />
                            </button>

                            <button
                              type="button"
                              onClick={(e) => handleOpenRenameModal(conv, e)}
                              className="opacity-75 sm:opacity-0 group-hover:opacity-100 p-1 hover:bg-slate-200/80 text-cyan-900 rounded-md transition-opacity cursor-pointer"
                              title={`Rename ${conv.defaultLabel}`}
                              aria-label={`Rename ${conv.defaultLabel}`}
                            >
                              <Edit2 className="w-3 h-3" />
                            </button>

                            <button
                              type="button"
                              onClick={(e) => handlePromptDelete(conv, e)}
                              className="p-1 hover:bg-rose-100 text-slate-400 hover:text-rose-700 rounded-md transition-colors cursor-pointer"
                              title={`Delete ${conv.customName || conv.defaultLabel}`}
                              aria-label={`Delete ${conv.customName || conv.defaultLabel}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                {/* Sidebar Footer */}
                <div className="px-3 py-2 bg-[#e6ecf4] border-t border-[#b8c6d4] text-[11px] text-slate-700 flex items-center justify-between shrink-0">
                  <span className="font-bold text-slate-900 truncate">Owner Inbox (Festus)</span>
                  <button
                    onClick={handleOwnerLogout}
                    className="text-[11px] text-rose-700 hover:text-rose-900 hover:underline cursor-pointer font-bold whitespace-nowrap"
                  >
                    Log Out
                  </button>
                </div>
              </div>
            )}

            {/* ==================================================== */}
            {/* MAIN CHAT AREA                                       */}
            {/* ==================================================== */}
            <div className="flex-1 flex flex-col bg-[#efeae2] relative min-w-0 h-full overflow-hidden">

              {/* 1. SLIM & COMPACT SLATE HEADER (MATCHES NAVBAR THEME) */}
              <div className="bg-[#243346] border-b border-[#1b2634] px-3 sm:px-4 py-2.5 flex items-center justify-between shadow-xs text-white select-none z-10 shrink-0">
                
                {/* Left Header Group: Drawer Toggle (Owner mobile) & Profile Avatar */}
                <div className="flex items-center gap-2 sm:gap-3 min-w-0">
                  {/* Back to Inquiries List Button (Owner) */}
                  {isOwner && (
                    <button
                      type="button"
                      onClick={() => {
                        setIsMobileListOpen(true);
                        setIsOwnerChatSelected(false);
                      }}
                      className="md:hidden p-1 hover:bg-white/15 rounded-md text-white cursor-pointer shrink-0"
                      title="Back to Visitor Inquiries"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                    </button>
                  )}

                  {/* Profile Avatar */}
                  <div
                    className={`relative ${avatarSizeClass} rounded-full overflow-hidden border border-white/90 shadow-xs bg-slate-200 shrink-0 flex items-center justify-center ${
                      isOwner ? 'cursor-pointer' : ''
                    }`}
                    onClick={() => {
                      if (isOwner) setShowHeaderSettings(!showHeaderSettings);
                    }}
                    title={isOwner ? "Click to adjust avatar size" : profileName}
                  >
                    {profileAvatar ? (
                      <img
                        src={profileAvatar}
                        alt={profileName}
                        loading="lazy"
                        decoding="async"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <User className="w-1/2 h-1/2 text-slate-500" />
                    )}
                    <span className="absolute bottom-0 right-0 block h-2 w-2 rounded-full bg-emerald-400 ring-1 ring-[#243346]" />
                  </div>

                  {/* Contact Info & Title */}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1">
                      <h2 className="text-xs sm:text-sm font-bold tracking-tight truncate">
                        {profileName}
                      </h2>
                      <span className="inline-flex items-center justify-center w-3 h-3 rounded-full bg-white text-[#243346] text-[8px] font-bold shrink-0">
                        ✓
                      </span>

                      {/* Important Star Badge on Active Conversation (Owner) */}
                      {isOwner && activeConversation.important && (
                        <span className="text-amber-300 inline-flex items-center shrink-0" title="Important Conversation">
                          <Star className="w-3 h-3 fill-amber-300" />
                        </span>
                      )}
                    </div>

                    <div className="text-[10px] text-slate-300 font-medium flex items-center gap-1 truncate">
                      <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                      <span className="truncate">
                        {isOwner
                          ? (isOwnerChatSelected && activeConversation.id !== 'inbox-empty'
                              ? `In conversation with ${activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel}`
                              : 'Visitor Inquiries Overview')
                          : 'online · Direct Channel'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Right Header Group: Compact Non-Overlapping Controls */}
                <div className="flex items-center gap-1 text-slate-200 shrink-0 flex-wrap justify-end">
                  {/* Search Button */}
                  <button
                    type="button"
                    onClick={() => setIsSearchOpen(!isSearchOpen)}
                    className={`p-1 rounded-md transition-colors cursor-pointer shrink-0 ${
                      isSearchOpen ? 'bg-white/30 text-white' : 'hover:bg-white/15 text-white'
                    }`}
                    title="Search messages and shared files"
                  >
                    <Search className="w-3.5 h-3.5" />
                  </button>

                  {/* Visitor Controls: Login (when signed out), Restore, Copy ID (only after login) & Clear */}
                  {!isOwner && (
                    <>
                      {!isVisitorLoggedIn && (
                        <button
                          type="button"
                          onClick={() => {
                            setVisitorModalInitialTab('create');
                            setIsVisitorProfileModalOpen(true);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white text-[10px] font-bold transition-colors cursor-pointer border border-cyan-400/50 shadow-xs shrink-0"
                          title="Create chat account or log in"
                        >
                          <User className="w-3 h-3 text-cyan-100 shrink-0" />
                          <span>Login</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setVisitorModalInitialTab('restore');
                          setIsVisitorProfileModalOpen(true);
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-800/90 hover:bg-slate-700 text-white text-[10px] font-bold transition-colors cursor-pointer border border-cyan-400/40 shadow-xs shrink-0"
                        title="Restore session by Login ID or Email"
                      >
                        <History className="w-3 h-3 text-cyan-300 shrink-0" />
                        <span className="hidden xs:inline sm:inline">Restore</span>
                      </button>

                      {isVisitorLoggedIn && visitorId && (
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(visitorId);
                            setCopiedVisitorId(true);
                            setTimeout(() => setCopiedVisitorId(false), 2000);
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-cyan-700 hover:bg-cyan-600 text-white text-[10px] font-semibold transition-colors cursor-pointer border border-cyan-500 shadow-xs max-w-[96px] sm:max-w-[120px] truncate shrink-0"
                          title="Copy your Login ID to restore this chat on another device"
                        >
                          <Copy className="w-3 h-3 text-cyan-200 shrink-0" />
                          <span className="truncate">{copiedVisitorId ? 'Copied!' : `ID: ${visitorId}`}</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setIsVisitorClearModalOpen(true)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-white/10 hover:bg-white/20 text-white text-[10px] font-semibold transition-colors cursor-pointer border border-white/15 shadow-xs shrink-0"
                        title="Clear your chat screen"
                      >
                        <RotateCcw className="w-3 h-3 shrink-0" />
                        <span className="hidden sm:inline">Clear</span>
                      </button>
                    </>
                  )}

                  {/* Owner Controls: Star Important, Rename, Mail & Delete (hidden on visitor interface) */}
                  {isOwner && isOwnerChatSelected && activeConversation.id !== 'inbox-empty' && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleToggleImportant(activeConversation.id)}
                        className={`p-1 rounded-md hover:bg-white/15 transition-colors cursor-pointer shrink-0 ${
                          activeConversation.important ? 'text-amber-300' : 'text-white'
                        }`}
                        title={activeConversation.important ? "Remove Important star" : "Mark as Important"}
                      >
                        <Star className={`w-3.5 h-3.5 ${activeConversation.important ? 'fill-amber-300' : ''}`} />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleOpenRenameModal(activeConversation)}
                        className="hidden sm:inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-white/15 hover:bg-white/25 text-white text-[10px] font-semibold transition-colors cursor-pointer shrink-0"
                        title="Rename contact identity"
                      >
                        <Edit2 className="w-3 h-3 shrink-0" />
                        <span>Rename</span>
                      </button>
                    </>
                  )}

                  {/* Direct Mail Alert Button (Owner Only — removed from visitor chat interface) */}
                  {isOwner && (
                    <a
                      href={`mailto:${profileEmail}?subject=Direct%20Portfolio%20Inquiry`}
                      className="p-1 hover:bg-white/15 rounded-md text-white transition-colors cursor-pointer shrink-0"
                      title={`Email ${profileEmail}`}
                    >
                      <Mail className="w-3.5 h-3.5" />
                    </a>
                  )}

                  {/* Delete Inquiry Action Button (Owner Only — removed from visitor chat interface) */}
                  {isOwner && isOwnerChatSelected && activeConversation.id !== 'inbox-empty' && (
                    <button
                      type="button"
                      disabled={conversations.length === 0 || activeConversation.id === 'inbox-empty'}
                      onClick={(e) => {
                        if (conversations.length === 0 || activeConversation.id === 'inbox-empty') {
                          setShowMailNotice('No active inquiries in inbox to delete.');
                          return;
                        }
                        handlePromptDelete(activeConversation, e);
                      }}
                      className={`p-1 rounded-md transition-colors inline-flex items-center gap-1 cursor-pointer shrink-0 ${
                        conversations.length === 0 || activeConversation.id === 'inbox-empty'
                          ? 'opacity-40 cursor-not-allowed hover:bg-transparent text-slate-400'
                          : 'hover:bg-red-500/25 text-red-200 hover:text-white'
                      }`}
                      title="Delete this inquiry thread"
                    >
                      <Trash2 className="w-3.5 h-3.5 text-red-400" />
                      <span className="hidden md:inline text-[10px] font-semibold text-red-100">Delete</span>
                    </button>
                  )}

                  {/* Header Size / Density Settings (Owner Only) */}
                  {isOwner && (
                    <button
                      type="button"
                      onClick={() => setShowHeaderSettings(!showHeaderSettings)}
                      className="p-1 hover:bg-white/15 rounded-md text-white transition-colors cursor-pointer shrink-0"
                      title="Adjust header density"
                    >
                      <Sliders className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Density Bar (Owner Only) */}
              {isOwner && showHeaderSettings && (
                <div className="bg-[#1a2533] px-4 py-1.5 text-white flex items-center justify-between text-[11px] font-medium border-b border-slate-700 animate-fade-in">
                  <span className="flex items-center gap-1">
                    <Sliders className="w-3 h-3 text-cyan-200" />
                    Adjust Profile Icon &amp; Header Density:
                  </span>
                  <div className="flex items-center gap-1.5 bg-black/30 p-0.5 rounded-md">
                    {(['sm', 'md', 'lg'] as const).map((size) => (
                      <button
                        key={size}
                        onClick={() => setHeaderAvatarSize(size)}
                        className={`px-2 py-0.5 rounded text-[10px] font-bold uppercase transition-colors cursor-pointer ${
                          headerAvatarSize === size
                            ? 'bg-white text-[#243346] shadow-xs'
                            : 'text-slate-300 hover:bg-white/10'
                        }`}
                      >
                        {size === 'sm' ? 'Compact' : size === 'md' ? 'Default' : 'Large'}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* VISITOR PERSONA STATUS BANNER */}
              {!isOwner && (
                <div className="bg-[#e4ebf3] border-b border-[#b8c6d4] px-3 sm:px-4 py-1.5 flex items-center justify-between text-xs text-slate-700 shrink-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="relative w-6 h-6 rounded-full overflow-hidden bg-slate-300 border border-slate-400 shrink-0 flex items-center justify-center font-bold text-[10px] text-white shadow-2xs">
                      <div className={`w-full h-full ${isVisitorLoggedIn ? (visitorProfile.avatarColor || 'bg-slate-700') : 'bg-slate-500'} flex items-center justify-center`}>
                        {isVisitorLoggedIn ? (visitorProfile.name || 'U').charAt(0).toUpperCase() : 'U'}
                      </div>
                      {isVisitorLoggedIn && visitorProfile.avatarUrl && (
                        <img
                          src={visitorProfile.avatarUrl}
                          alt={visitorProfile.name}
                          loading="lazy"
                          decoding="async"
                          className="absolute inset-0 w-full h-full object-cover"
                          onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }}
                        />
                      )}
                    </div>
                    <div className="truncate text-[11px]">
                      <span className="text-slate-500 font-medium">User: </span>
                      <span className="font-bold text-slate-900">
                        {isVisitorLoggedIn ? (visitorProfile.name || 'User') : 'Guest'}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setVisitorModalInitialTab('create');
                      setIsVisitorProfileModalOpen(true);
                    }}
                    className="text-[11px] text-[#243346] hover:text-black font-bold hover:underline flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <Edit2 className="w-3 h-3" />
                    <span>Edit</span>
                  </button>
                </div>
              )}

              {/* SEARCH INTERFACE PANEL */}
              {isSearchOpen && (
                <div className="bg-white border-b border-slate-300 shadow-md p-3 z-15 animate-fade-in font-sans">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        autoFocus
                        placeholder="Search text messages, files, or keywords..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className="w-full pl-9 pr-8 py-1.5 bg-slate-50 border border-slate-300 rounded-lg text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-[#1e88e5]"
                      />
                      {searchQuery && (
                        <button
                          onClick={() => setSearchQuery('')}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg text-[11px]">
                      {(['all', 'messages', 'files'] as const).map((type) => (
                        <button
                          key={type}
                          onClick={() => setSearchFilterType(type)}
                          className={`px-2 py-1 rounded capitalize font-medium cursor-pointer ${
                            searchFilterType === type
                              ? 'bg-[#1e88e5] text-white shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {type}
                        </button>
                      ))}
                    </div>

                    <button
                      onClick={() => {
                        setIsSearchOpen(false);
                        setSearchQuery('');
                      }}
                      className="p-1.5 hover:bg-slate-100 rounded-lg text-slate-500 cursor-pointer"
                      title="Close search"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>

                  {/* Search Results */}
                  {searchQuery.trim() && (
                    <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 text-xs mt-1 border-t border-slate-100 pt-1">
                      {searchResults.length === 0 ? (
                        <div className="py-3 text-center text-slate-400 text-xs">
                          No messages or shared files matching "{searchQuery}"
                        </div>
                      ) : (
                        searchResults.map((res, i) => (
                          <div
                            key={i}
                            onClick={() => {
                              if (isOwner) handleSelectConversation(res.convId);
                              setIsSearchOpen(false);
                            }}
                            className="p-2 hover:bg-slate-50 rounded flex items-start justify-between gap-2 cursor-pointer"
                          >
                            <div className="min-w-0">
                              <span className="font-semibold text-cyan-800 text-[11px] block">
                                {isOwner ? `In ${res.convName} (${res.message.timestamp}):` : `Message (${res.message.timestamp}):`}
                              </span>
                              {res.matchedAttachment ? (
                                <div className="flex items-center gap-1.5 text-slate-800 font-medium mt-0.5">
                                  <FileText className="w-3.5 h-3.5 text-cyan-600" />
                                  <span>{res.matchedAttachment.name}</span>
                                  <span className="text-[10px] text-slate-400">({res.matchedAttachment.size})</span>
                                </div>
                              ) : (
                                <p className="text-slate-700 truncate mt-0.5">{res.message.text}</p>
                              )}
                            </div>
                            <span className="text-[10px] font-bold text-cyan-600 bg-cyan-50 px-1.5 py-0.5 rounded shrink-0">
                              View
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* TOPIC SUGGESTIONS CHIPS BAR (Visible inside active chat or visitor view) */}
              {(!isOwner || (isOwnerChatSelected && !isMobileListOpen && activeConversation.id !== 'inbox-empty')) && (
                <div className="bg-[#f0f4f2] px-2.5 py-1 border-b border-[#d0ded7] flex items-center gap-1 overflow-x-auto text-[10px] font-sans shrink-0">
                  <span className="text-slate-500 font-bold uppercase tracking-wider shrink-0 text-[9px]">
                    Topics:
                  </span>
                  {TOPIC_SUGGESTIONS.map((chip, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => handleQuickTopicChip(chip)}
                      className="px-2 py-0.5 rounded-full bg-white hover:bg-[#243346] hover:text-white text-slate-700 border border-[#b8c6d4] transition-colors whitespace-nowrap cursor-pointer shadow-2xs font-medium shrink-0"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              )}

              {/* 2. CHAT FEED BODY (THE ONLY PART THAT SCROLLS UP AND DOWN) */}
              <div
                ref={chatFeedRef}
                onScroll={handleChatScroll}
                className="flex-1 min-h-0 p-3 sm:p-4 overflow-y-auto space-y-3 font-sans relative text-[0.95em] overscroll-contain"
                style={{
                  backgroundColor: '#dce1e8',
                  backgroundImage: `radial-gradient(#c5ccd6 1px, transparent 1px)`,
                  backgroundSize: '18px 18px'
                }}
              >
                {/* Owner Overview Prompt (No active inquiry thread opened yet) */}
                {isOwner && (!isOwnerChatSelected || activeConversation.id === 'inbox-empty') ? (
                  <div className="my-12 max-w-md mx-auto p-5 rounded-2xl bg-white/95 border border-slate-300 text-center space-y-2 shadow-xs">
                    <div className="w-10 h-10 rounded-full bg-cyan-100 text-cyan-800 flex items-center justify-center mx-auto">
                      <MessageSquare className="w-5 h-5" />
                    </div>
                    <h3 className="font-bold text-slate-900 text-sm">
                      Visitor Inquiries Inbox
                    </h3>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      {conversations.length === 0
                        ? 'No visitor inquiries recorded yet. Incoming visitor conversations will appear in your sidebar.'
                        : 'Select a visitor conversation from the left sidebar to read messages and reply.'}
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Date Badge */}
                    <div className="flex justify-center my-1">
                      <span className="px-2.5 py-0.5 rounded-full bg-slate-900/15 backdrop-blur-xs text-slate-700 text-[10px] font-bold shadow-xs">
                        DIRECT CHANNEL
                      </span>
                    </div>

                    {/* Empty State Welcome Card */}
                    {messages.length === 0 && (
                      <div className="my-8 max-w-md mx-auto p-4 rounded-2xl bg-white/90 backdrop-blur-xs border border-slate-300 text-center space-y-2 shadow-xs">
                        <div className="w-10 h-10 rounded-full bg-cyan-100 text-cyan-800 flex items-center justify-center mx-auto">
                          <Mail className="w-5 h-5" />
                        </div>
                        <h3 className="font-bold text-slate-900 text-sm">
                          {isOwner ? `Direct Channel with ${activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel || 'Visitor'}` : 'Direct Messaging with Festus Johnson'}
                        </h3>
                        <p className="text-xs text-slate-600 leading-relaxed">
                          {isOwner
                            ? 'No messages in this inquiry thread yet. Reply to this visitor or initiate communication below.'
                            : "Send a message, design review request, voice note, or project specification below. Messages are delivered directly to Festus's private inbox."}
                        </p>
                      </div>
                    )}

                {/* 3. Interleaved Rendering:
                    Render the unified messages array linearly in a single map loop:
                    - If sender_id is the owner, align the chat bubble to the right (green: #dcf8c6).
                    - If sender_id is the visitor, align the chat bubble to the left (white: bg-white).
                    Ensure messages interleave back-and-forth naturally by their exact creation time (01:45 PM -> 01:46 PM -> 01:47 PM)
                    rather than grouping sent messages together and received messages together. */}
                {messages.map((msg) => {
                  const isOwnerSender = msg.sender === 'festus' || (msg.sender_id && (msg.sender_id === resolvedOwnerId || msg.sender_id === 'festus'));
                  const isRight = isOwner ? isOwnerSender : !isOwnerSender;
                  const isLeft = !isRight;
                  const bubbleSenderLabel = isRight
                    ? 'You'
                    : isOwner
                    ? (activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel || 'Visitor')
                    : (profileName.split(',')[0] || 'Festus');
                  const triggerReply = () => {
                    if (!isOwner && !isVisitorLoggedIn) {
                      setIsLoginRequiredPopupOpen(true);
                      return;
                    }
                    const snippet = (msg.text || '').trim() || (msg.voiceNote ? `Voice note (${formatDuration(msg.voiceNote.duration || 0)})` : (msg.attachments?.[0]?.name ? `File: ${msg.attachments[0].name}` : 'Message'));
                    setReplyingTo({
                      id: msg.id,
                      sender: isOwnerSender ? 'festus' : 'visitor',
                      senderName: bubbleSenderLabel,
                      snippet: snippet.slice(0, 200),
                    });
                    setTimeout(() => messageInputRef.current?.focus(), 40);
                  };
                  const currentSwipeOffset = swipingMsgId === msg.id ? swipeOffsetX : 0;

                  return (
                    <div
                      key={msg.id}
                      id={`chat-msg-${msg.id}`}
                      onTouchStart={(e) => {
                        const t = e.touches[0];
                        if (!t) return;
                        swipeTouchRef.current = { msgId: msg.id, startX: t.clientX, startY: t.clientY, active: false };
                      }}
                      onTouchMove={(e) => {
                        const st = swipeTouchRef.current;
                        if (!st || st.msgId !== msg.id) return;
                        const t = e.touches[0];
                        if (!t) return;
                        const dx = t.clientX - st.startX;
                        const dy = t.clientY - st.startY;
                        if (!st.active) {
                          if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
                            swipeTouchRef.current = null;
                            return;
                          }
                          if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
                            st.active = true;
                          }
                        }
                        if (st.active) {
                          // Allow natural swipe right (or gentle left) up to 64px to trigger reply
                          const clamped = Math.max(-56, Math.min(64, dx));
                          setSwipingMsgId(msg.id);
                          setSwipeOffsetX(clamped);
                        }
                      }}
                      onTouchEnd={() => {
                        const st = swipeTouchRef.current;
                        if (st && st.msgId === msg.id && Math.abs(swipeOffsetX) >= 42) {
                          triggerReply();
                        }
                        swipeTouchRef.current = null;
                        setSwipingMsgId(null);
                        setSwipeOffsetX(0);
                      }}
                      onTouchCancel={() => {
                        swipeTouchRef.current = null;
                        setSwipingMsgId(null);
                        setSwipeOffsetX(0);
                      }}
                      className={`flex items-end gap-2 transition-colors rounded-xl ${
                        isRight ? 'justify-end' : 'justify-start'
                      } ${highlightedMsgId === msg.id ? 'bg-cyan-200/45 py-1 px-1 -mx-1' : ''}`}
                    >
                      {/* Swipe indicator icon */}
                      {swipingMsgId === msg.id && Math.abs(currentSwipeOffset) > 18 && (
                        <div className="self-center w-6 h-6 rounded-full bg-[#243346]/90 text-white flex items-center justify-center shrink-0 shadow-sm">
                          <CornerUpLeft className="w-3.5 h-3.5" />
                        </div>
                      )}

                      {/* Left Avatar for received messages */}
                      {isLeft && (
                        <div className="relative w-6.5 h-6.5 rounded-full overflow-hidden bg-slate-300 shrink-0 mb-0.5 shadow-xs border border-white flex items-center justify-center text-[10px] font-bold text-white">
                          <span className={`${activeConversation.avatarColor || 'bg-slate-700'} w-full h-full flex items-center justify-center`}>
                            {(activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel || 'V').charAt(0).toUpperCase()}
                          </span>
                          {!isOwner ? (
                            <img
                              src={profileAvatar}
                              alt={profileName}
                              className="absolute inset-0 w-full h-full object-cover"
                              onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }}
                            />
                          ) : activeConversation.avatarUrl ? (
                            <img
                              src={activeConversation.avatarUrl}
                              alt={activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel}
                              className="absolute inset-0 w-full h-full object-cover"
                              onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }}
                            />
                          ) : null}
                        </div>
                      )}

                      {/* Message Bubble: Right is Green (#dcf8c6), Left is White (bg-white) */}
                      <div
                        style={
                          currentSwipeOffset !== 0
                            ? { transform: `translateX(${currentSwipeOffset}px)`, transition: 'none' }
                            : { transform: 'translateX(0)', transition: 'transform 160ms ease-out' }
                        }
                        className={`max-w-[85%] sm:max-w-md md:max-w-lg px-3 py-2 rounded-xl text-[11.5px] sm:text-[12.5px] leading-snug shadow-xs relative group/msg ${
                          isRight
                            ? 'bg-[#dcf8c6] text-slate-950 rounded-br-xs border border-[#c4e8aa]'
                            : 'bg-white text-slate-900 rounded-bl-xs border border-slate-200'
                        }`}
                      >
                        {/* Quoted Reply Block inside Bubble */}
                        {msg.replyTo && (
                          <button
                            type="button"
                            onClick={() => {
                              const el = document.getElementById(`chat-msg-${msg.replyTo!.id}`);
                              if (el) {
                                el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                                setHighlightedMsgId(msg.replyTo!.id);
                                setTimeout(() => setHighlightedMsgId((cur) => (cur === msg.replyTo!.id ? null : cur)), 1400);
                              }
                            }}
                            className={`w-full text-left mb-1.5 px-2.5 py-1.5 rounded-lg border-l-[3px] transition-colors cursor-pointer ${
                              isRight
                                ? 'bg-black/6 hover:bg-black/10 border-[#128c7e]'
                                : 'bg-slate-100 hover:bg-slate-200/80 border-cyan-800'
                            }`}
                          >
                            <div className="text-[10px] font-bold text-[#128c7e] truncate">
                              {msg.replyTo.sender === (isOwner ? 'festus' : 'visitor') ? 'You' : msg.replyTo.senderName}
                            </div>
                            <p className="text-[10.5px] text-slate-700 line-clamp-2 leading-snug break-words">
                              {msg.replyTo.snippet}
                            </p>
                          </button>
                        )}
                        {/* Inline Message Edit Interface (Active user only) */}
                        {editingMessageId === msg.id ? (
                          <div className="py-1 min-w-[210px] sm:min-w-[280px] space-y-2">
                            <textarea
                              autoFocus
                              value={editingText}
                              onChange={(e) => setEditingText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' && !e.shiftKey) {
                                  e.preventDefault();
                                  handleSaveEdit(msg.id);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  handleCancelEdit();
                                }
                              }}
                              rows={Math.max(2, Math.min(6, editingText.split('\n').length))}
                              placeholder="Edit message..."
                              className="w-full p-2 text-[11.5px] sm:text-[12.5px] bg-white text-slate-900 border border-[#9fd883] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#128c7e] resize-none leading-relaxed font-sans shadow-inner"
                            />
                            <div className="flex items-center justify-between gap-2 pt-0.5">
                              <span className="text-[9px] text-slate-500 font-mono">
                                Enter to save • Esc to cancel
                              </span>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={handleCancelEdit}
                                  disabled={isSavingEdit}
                                  className="px-2 py-0.5 rounded text-[10px] font-sans font-medium text-slate-600 hover:text-slate-900 hover:bg-black/5 transition-colors cursor-pointer"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleSaveEdit(msg.id)}
                                  disabled={isSavingEdit || !editingText.trim() || editingText.trim() === (msg.text || '').trim()}
                                  className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded text-[10px] font-sans font-bold bg-[#128c7e] hover:bg-[#075e54] text-white transition-colors cursor-pointer disabled:opacity-50 shadow-2xs"
                                >
                                  {isSavingEdit ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <Check className="w-3 h-3" />
                                  )}
                                  <span>Save</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <>
                            {/* Text Content */}
                            {msg.text && (
                              <p className="whitespace-pre-wrap font-sans">{msg.text}</p>
                            )}
                          </>
                        )}

                        {/* Voice Note Player */}
                        {msg.voiceNote && (
                          <div className="my-1">
                            <VoiceNotePlayer
                              voiceNote={msg.voiceNote}
                              isSender={!isLeft}
                              senderName={isLeft ? (isOwner ? (activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel) : profileName) : undefined}
                            />
                          </div>
                        )}

                        {/* Shared Files & Attachments */}
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="mt-2 space-y-2 pt-1.5 border-t border-black/10">
                            {msg.attachments.map((att) => {
                              // Private Cloudflare R2 attachments never use public URLs — resolve via authorized signed access
                              if (att.storage_provider === 'cloudflare_r2' && att.bucket_key) {
                                const storedVisitorEmail =
                                  typeof window !== 'undefined'
                                    ? localStorage.getItem('visitor_email') || undefined
                                    : undefined;
                                return (
                                  <PrivateChatR2Attachment
                                    key={att.id}
                                    attachment={{
                                      id: att.id,
                                      name: att.name,
                                      size: att.size,
                                      type: att.type,
                                      bucket_key: att.bucket_key,
                                      mime_type: att.mime_type,
                                      r2AccessToken: att.r2AccessToken,
                                    }}
                                    conversationId={activeConversation.id}
                                    visitorId={visitorId || activeConversation.visitorId}
                                    email={storedVisitorEmail}
                                    onExpandImage={(url) => setSelectedChatImage(url)}
                                  />
                                );
                              }

                              const isImage = att.type === 'image' || (att.url && (att.url.startsWith('data:image/') || att.url.includes('/images/'))) || /\.(jpg|jpeg|png|webp|gif|svg|bmp)$/i.test(att.name || '');
                              const isPdf = att.type === 'pdf' || (att.url && att.url.includes('.pdf')) || /\.pdf$/i.test(att.name || '');
                              const isCad = att.type === 'cad' || /\.(step|stp|sldprt|sldasm|iges|igs|dwg|dxf)$/i.test(att.name || '');

                              return (
                                <div
                                  key={att.id}
                                  className="p-2 rounded-xl bg-black/5 flex flex-col gap-2 text-xs border border-black/10 overflow-hidden"
                                >
                                  {/* Image Preview Card */}
                                  {isImage && att.url && (
                                    <div className="w-full max-h-56 overflow-hidden rounded-lg bg-slate-900/10 flex items-center justify-center relative group/img">
                                      <img
                                        src={att.url}
                                        alt={att.name}
                                        className="max-h-56 w-full object-contain cursor-pointer hover:scale-102 transition-transform"
                                        onClick={() => setSelectedChatImage(att.url!)}
                                      />
                                      <button
                                        type="button"
                                        onClick={() => setSelectedChatImage(att.url!)}
                                        className="absolute bottom-2 right-2 p-1.5 rounded-lg bg-black/70 text-white opacity-0 group-hover/img:opacity-100 transition-opacity text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                                      >
                                        <Eye className="w-3 h-3" />
                                        <span>Expand</span>
                                      </button>
                                    </div>
                                  )}

                                  <div className="flex items-center justify-between gap-2 min-w-0">
                                    <div className="flex items-center gap-2 min-w-0">
                                      {isPdf ? (
                                        <FileText className="w-4 h-4 text-red-600 shrink-0" />
                                      ) : isCad ? (
                                        <FileText className="w-4 h-4 text-cyan-700 shrink-0" />
                                      ) : (
                                        <ImageIcon className="w-4 h-4 text-emerald-600 shrink-0" />
                                      )}
                                      <div className="min-w-0">
                                        <p className="font-semibold truncate text-[11px] text-slate-900" title={att.name}>
                                          {att.name}
                                        </p>
                                        <span className="text-[10px] text-slate-500">{att.size}</span>
                                      </div>
                                    </div>

                                    {/* Download Icon Button */}
                                    {att.url ? (
                                      <a
                                        href={att.url}
                                        download={att.name}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="w-7 h-7 bg-[#243346] hover:bg-[#1a2533] text-white rounded-lg shadow-2xs shrink-0 inline-flex items-center justify-center cursor-pointer transition-colors"
                                        title={`Download ${att.name}`}
                                        aria-label={`Download ${att.name}`}
                                      >
                                        <Download className="w-3.5 h-3.5" />
                                      </a>
                                    ) : (
                                      <span className="text-[10px] text-[#243346] font-bold bg-white/80 px-1.5 py-0.5 rounded shadow-xs shrink-0">
                                        Shared File
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Timestamp, Edited Tag, Seen Indicators, and Clean Inline Edit Trigger */}
                        <div className="mt-1 flex items-center justify-end gap-1.5 text-[10px] text-slate-500 font-mono">
                          {msg.is_edited && (
                            <span className="text-[9px] italic text-slate-500 font-sans">
                              (edited)
                            </span>
                          )}

                          <span>{msg.timestamp}</span>

                          {msg.status === 'seen' ? (
                            <span
                              className="text-[#243346] font-bold text-xs"
                              title="Seen (marked twice)"
                            >
                              ✓✓
                            </span>
                          ) : (
                            <span
                              className="text-slate-400 font-bold text-xs"
                              title="Delivered (marked once)"
                            >
                              ✓
                            </span>
                          )}

                          {/* Desktop / Tap Reply Button */}
                          {editingMessageId !== msg.id && (
                            <button
                              type="button"
                              onClick={triggerReply}
                              className="opacity-65 sm:opacity-0 sm:group-hover/msg:opacity-100 p-0.5 hover:bg-black/10 rounded text-slate-500 hover:text-slate-800 transition-opacity cursor-pointer inline-flex items-center justify-center"
                              title="Reply to message"
                              aria-label="Reply to message"
                            >
                              <CornerUpLeft className="w-2.5 h-2.5 stroke-[1.75]" />
                            </button>
                          )}

                          {/* Clean Inline Edit Button (Strictly for messages sent by the active user; NO delete feature) */}
                          {isRight && editingMessageId !== msg.id && (
                            <button
                              type="button"
                              onClick={() => handleStartEdit(msg)}
                              className="opacity-70 sm:opacity-0 sm:group-hover/msg:opacity-100 p-0.5 hover:bg-black/10 rounded text-slate-400 hover:text-slate-700 transition-opacity cursor-pointer inline-flex items-center justify-center"
                              title="Edit message"
                              aria-label="Edit message"
                            >
                              <Edit2 className="w-2.5 h-2.5 stroke-[1.25]" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Right Avatar for Visitor (in visitor view) */}
                      {isRight && !isOwner && (
                        <div className="relative w-6.5 h-6.5 rounded-full overflow-hidden bg-slate-300 shrink-0 mb-0.5 shadow-xs border border-white flex items-center justify-center text-[10px] font-bold text-white">
                          <span className={`${visitorProfile.avatarColor || 'bg-slate-700'} w-full h-full flex items-center justify-center`}>
                            {(visitorProfile.name || 'V').charAt(0).toUpperCase()}
                          </span>
                          {visitorProfile.avatarUrl && (
                            <img
                              src={visitorProfile.avatarUrl}
                              alt={visitorProfile.name}
                              className="absolute inset-0 w-full h-full object-cover"
                              onError={(e) => { (e.currentTarget as HTMLElement).style.display = 'none'; }}
                            />
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Scroll Anchor */}
                <div ref={messagesEndRef} />
                </>
                )}
              </div>

              {/* FLOATING QUICK SCROLL TO BOTTOM BUTTON (Icon only) */}
              {isUserScrolledUp && (!isOwner || (isOwnerChatSelected && !isMobileListOpen && activeConversation.id !== 'inbox-empty')) && (
                <button
                  type="button"
                  onClick={() => {
                    isUserScrolledUpRef.current = false;
                    setIsUserScrolledUp(false);
                    scrollToBottom('smooth', true);
                  }}
                  className="absolute bottom-20 right-4 sm:right-6 z-30 w-9 h-9 rounded-full bg-[#243346]/92 hover:bg-[#1a2533] text-white shadow-lg border border-white/20 flex items-center justify-center backdrop-blur-xs transition-all cursor-pointer hover:scale-105 active:scale-95"
                  title="Scroll to latest messages"
                  aria-label="Scroll to latest messages"
                >
                  <ArrowDown className="w-4 h-4 text-white" />
                </button>
              )}

              {/* ======================================================== */}
              {/* RIGIDLY FIXED BASE CONTAINER (ONLY SHOWN INSIDE ACTIVE CHAT) */}
              {/* ======================================================== */}
              {(!isOwner || (isOwnerChatSelected && !isMobileListOpen && activeConversation.id !== 'inbox-empty')) && (
              <div className="sticky bottom-0 left-0 right-0 z-30 w-full shrink-0 bg-[#f0f2f5] border-t border-[#b8c6d4] pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-[0_-3px_12px_rgba(0,0,0,0.08)]">
                {/* QUOTED REPLY BANNER (WhatsApp-style preview card above input bar) */}
                {replyingTo && (
                  <div className="px-2.5 pt-2">
                    <div className="relative rounded-2xl bg-[#243346] text-white pl-3.5 pr-8 py-2 shadow-md border border-white/10 overflow-hidden">
                      <span
                        className="absolute left-0 top-0 bottom-0 w-1 bg-white"
                        aria-hidden="true"
                      />
                      <div className="text-[11.5px] font-bold text-white leading-tight truncate">
                        {replyingTo.sender === (isOwner ? 'festus' : 'visitor') ? 'You' : replyingTo.senderName}
                      </div>
                      <p className="text-[11px] text-slate-200 line-clamp-2 leading-snug mt-0.5 break-words">
                        {replyingTo.snippet}
                      </p>
                      <button
                        type="button"
                        onClick={() => setReplyingTo(null)}
                        className="absolute top-1.5 right-2 p-1 rounded-full hover:bg-white/15 text-slate-300 hover:text-white transition-colors cursor-pointer"
                        title="Cancel reply"
                        aria-label="Cancel reply"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}

                {/* ATTACHMENTS PREVIEW QUEUE */}
                {attachedFiles.length > 0 && (
                  <div className="px-3 py-1.5 bg-[#e2e8f0] border-b border-slate-300 flex items-center gap-2 overflow-x-auto text-xs">
                    <span className="text-slate-600 font-semibold text-[11px] shrink-0">
                      Ready to send:
                    </span>
                    {attachedFiles.map((att) => (
                      <div
                        key={att.id}
                        className="flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-slate-300 shadow-xs"
                      >
                        <FileText className="w-3 h-3 text-[#243346]" />
                        <span className="text-[11px] max-w-[120px] truncate">{att.name}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveAttachment(att.id)}
                          className="text-slate-400 hover:text-red-500 ml-1 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {/* 3. COMPACT BOTTOM INPUT BAR & WHATSAPP-STYLE VOICE RECORDER */}
                {isRecording ? (
                  /* LIVE WHATSAPP-STYLE VOICE RECORDING BAR */
                  <div className="p-2 sm:p-2.5 flex items-center gap-2 select-none animate-fadeIn">
                    {/* WhatsApp White Capsule Container */}
                    <div className="flex-1 flex items-center justify-between bg-white rounded-full px-3.5 sm:px-4 py-2 shadow-xs border border-slate-200/90 gap-2.5 sm:gap-3 min-w-0">
                      {/* Left: Blinking red recording dot + Live Timer */}
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="relative flex h-3 w-3 shrink-0">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
                          <span className="relative inline-flex rounded-full h-3 w-3 bg-red-600" />
                        </span>
                        <span className="text-xs sm:text-sm font-mono font-bold text-slate-800 whitespace-nowrap tracking-wide">
                          {formatDuration(recordingSeconds)}
                        </span>
                      </div>

                      {/* Middle: WhatsApp Dynamic Acoustic Equalizer Waveform */}
                      <div className="flex-1 flex items-center justify-center gap-[2.5px] sm:gap-1 h-5 overflow-hidden px-1">
                        {[10, 16, 22, 12, 26, 18, 30, 14, 24, 16, 28, 20, 14, 22, 18, 26, 14, 20].map((h, i) => (
                          <span
                            key={i}
                            style={{
                              height: `${Math.max(4, h * (0.8 + ((recordingSeconds + i) % 4) * 0.15))}px`,
                              animationDelay: `${(i % 5) * 120}ms`
                            }}
                            className="w-[2.5px] sm:w-[3px] bg-[#00a884] rounded-full animate-pulse transition-all duration-300"
                          />
                        ))}
                      </div>

                      <span className="text-[11px] text-slate-400 hidden lg:inline font-sans truncate select-none">
                        Recording voice note...
                      </span>

                      {/* Right inside capsule: Discard Trash Button */}
                      <button
                        type="button"
                        onClick={cancelVoiceRecording}
                        className="p-1.5 rounded-full hover:bg-red-50 text-slate-400 hover:text-red-500 transition-colors cursor-pointer shrink-0"
                        title="Discard and cancel voice note"
                      >
                        <Trash2 className="w-4.5 h-4.5" />
                      </button>
                    </div>

                    {/* Outside Capsule: Iconic WhatsApp Circular Green Send Button */}
                    <button
                      type="button"
                      onClick={stopAndSendVoiceRecording}
                      className="w-10 h-10 rounded-full bg-[#00a884] hover:bg-[#008f6f] text-white flex items-center justify-center shadow-md active:scale-95 transition-all cursor-pointer shrink-0"
                      title="Send voice note"
                    >
                      <Send className="w-4 h-4 fill-current ml-0.5" />
                    </button>
                  </div>
                ) : (
                  /* STANDARD MESSAGE & ATTACHMENT INPUT BAR (WHATSAPP STRUCTURE) */
                  <div className="p-2 sm:p-2.5">
                    <form onSubmit={handleSendMessage} className="flex items-center gap-1.5 sm:gap-2">
                      
                      {/* File Attachment Button */}
                      <div className="relative">
                        <input
                          type="file"
                          ref={fileInputRef}
                          onChange={handleFileUpload}
                          multiple
                          className="hidden"
                          id="chat-file-input"
                        />
                        <button
                          type="button"
                          disabled={isUploadingAttachment}
                          onClick={() => {
                            if (!isOwner && !isVisitorLoggedIn) {
                              setIsLoginRequiredPopupOpen(true);
                              return;
                            }
                            fileInputRef.current?.click();
                          }}
                          className="p-2 rounded-full hover:bg-slate-200 disabled:opacity-60 text-[#243346] transition-colors cursor-pointer disabled:cursor-wait shrink-0"
                          title={
                            isUploadingAttachment
                              ? 'Uploading attachment...'
                              : 'Attach documents, CAD files or images'
                          }
                        >
                          {isUploadingAttachment ? (
                            <Loader2 className="w-4.5 h-4.5 text-[#0e627c] animate-spin" />
                          ) : (
                            <Paperclip className="w-4.5 h-4.5 text-[#243346]" />
                          )}
                        </button>
                      </div>

                      {/* Message Input Box with Engineering Symbol Picker */}
                      <div className="flex-1 relative">
                        <input
                          ref={messageInputRef}
                          type="text"
                          placeholder={
                            isOwner
                              ? `Reply to ${activeConversation.visitorName || activeConversation.customName || activeConversation.defaultLabel} as Festus...`
                              : `Type message to Festus Johnson...`
                          }
                          value={inputMessage}
                          onChange={(e) => updateInputMessage(e.target.value)}
                          className="w-full px-3.5 py-2 bg-white rounded-full text-xs sm:text-sm text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-[#00a884] border border-slate-200 shadow-xs pr-8"
                        />
                        <button
                          type="button"
                          onClick={() => updateInputMessage(inputMessage + ' ⚙️ ')}
                          className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                          title="Insert engineering symbol"
                        >
                          <Smile className="w-4 h-4" />
                        </button>
                      </div>

                      {/* InChat Login Prompt Tooltip for Visitors */}
                      {loginTooltipVisible && !isOwner && !isVisitorLoggedIn && (
                        <div
                          role="alert"
                          className="absolute bottom-16 right-4 z-50 flex items-center gap-2 bg-[#243346] text-white text-xs font-semibold py-2 px-3.5 rounded-xl shadow-2xl border border-white/20 whitespace-nowrap animate-bounce"
                        >
                          <span className="w-2 h-2 rounded-full bg-amber-400 animate-ping shrink-0" />
                          <span>Click the InChat to Login First</span>
                          <button
                            type="button"
                            onClick={() => {
                              setLoginTooltipVisible(false);
                              setIsVisitorProfileModalOpen(true);
                            }}
                            className="ml-1 px-2.5 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white font-bold text-[11px] shadow-sm transition-colors cursor-pointer"
                          >
                            InChat
                          </button>
                        </div>
                      )}

                      {/* WhatsApp Circular Action Button (Mic when empty, Send when text present) */}
                      {inputMessage.trim() || attachedFiles.length > 0 ? (
                        <button
                          type="submit"
                          className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-[#00a884] hover:bg-[#008f6f] text-white flex items-center justify-center shadow-md active:scale-95 transition-all cursor-pointer shrink-0"
                          title="Send message"
                        >
                          <Send className="w-4 h-4 fill-current ml-0.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={startVoiceRecording}
                          className="w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-[#00a884] hover:bg-[#008f6f] text-white flex items-center justify-center shadow-md active:scale-95 transition-all cursor-pointer shrink-0"
                          title="Record voice note (WhatsApp style)"
                        >
                          <Mic className="w-4 h-4 sm:w-5 sm:h-5 text-white" />
                        </button>
                      )}
                    </form>
                  </div>
                )}
              </div>
              )}

            </div>

          </div>

        </div>

        {/* ======================================================== */}
        {/* RENAME CONTACT IDENTITY MODAL (OWNER ONLY)               */}
        {/* ======================================================== */}
        {editingConv && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs animate-fade-in font-sans">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 max-w-sm w-full p-5 relative">
              <button
                onClick={() => setEditingConv(null)}
                className="absolute right-4 top-4 p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>

              <div className="flex items-center gap-2.5 mb-3">
                <div className="w-8 h-8 rounded-full bg-[#243346]/15 text-[#243346] flex items-center justify-center font-bold">
                  <Edit2 className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-950">Rename Identity</h3>
                  <p className="text-[11px] text-slate-500">Currently: {editingConv.defaultLabel}</p>
                </div>
              </div>

              <form onSubmit={handleSaveContactName} className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Contact Name / Company
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Sarah Jenkins (Tesla Robotics)"
                    value={editNameInput}
                    onChange={(e) => setEditNameInput(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#243346]"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Inquiry Topic / Role (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Lead Hardware Engineer Consultation"
                    value={editRoleInput}
                    onChange={(e) => setEditRoleInput(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg border border-slate-300 text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#243346]"
                  />
                </div>

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setEditingConv(null)}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer font-medium"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-3.5 py-1.5 rounded-lg bg-[#243346] hover:bg-[#1a2533] text-white font-bold cursor-pointer"
                  >
                    Save Name
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* VISITOR CLEAR CHAT CONFIRMATION MODAL                   */}
        {/* ======================================================== */}
        {isVisitorClearModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs animate-fade-in font-sans">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 max-w-sm w-full p-5 relative">
              <button
                onClick={() => setIsVisitorClearModalOpen(false)}
                className="absolute right-4 top-4 p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>

              <div className="flex items-center gap-2.5 mb-3">
                <div className="w-9 h-9 rounded-full bg-cyan-50 text-[#243346] flex items-center justify-center shrink-0">
                  <RotateCcw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-950">Clear Chat Screen?</h3>
                  <p className="text-[11px] text-slate-500">Restart with a fresh conversation</p>
                </div>
              </div>

              <div className="text-xs text-slate-600 mb-4 leading-relaxed space-y-2">
                <p>
                  You can choose to <strong>remain in this conversation</strong> or <strong>clear your screen</strong> for a fresh start.
                </p>
                <div className="text-slate-600 text-[11px] bg-slate-50 p-2.5 rounded-lg border border-slate-200 leading-normal">
                  🔒 <strong>Note:</strong> Clearing your chat only resets your personal screen. All messages and voice notes you sent remain safely delivered to Festus in his inquiries inbox.
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsVisitorClearModalOpen(false)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer font-medium text-xs"
                >
                  Remain in Chat
                </button>
                <button
                  type="button"
                  onClick={handleVisitorClearChat}
                  className="px-3.5 py-1.5 rounded-lg bg-[#243346] hover:bg-[#1a2533] text-white font-bold cursor-pointer text-xs flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Clear Screen</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* LOGIN REQUIRED POPUP (UNAUTHENTICATED VISITOR SENDS)     */}
        {/* ======================================================== */}
        {isLoginRequiredPopupOpen && !isOwner && !isVisitorLoggedIn && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs animate-fade-in font-sans">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 max-w-sm w-full p-5 relative">
              <button
                type="button"
                onClick={() => setIsLoginRequiredPopupOpen(false)}
                className="absolute right-4 top-4 p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 transition-colors cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
              <div className="flex items-center gap-2.5 mb-3">
                <div className="w-9 h-9 rounded-full bg-cyan-50 text-cyan-800 flex items-center justify-center shrink-0">
                  <User className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-950">Please Log In First</h3>
                  <p className="text-[11px] text-slate-500">Create a chat account or restore yours</p>
                </div>
              </div>
              <p className="text-xs text-slate-600 mb-4 leading-relaxed">
                To send a message, voice note, or file, please log in first. You will receive a personal Login ID linked to your email so your chat stays saved and recoverable anytime.
              </p>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsLoginRequiredPopupOpen(false);
                    setVisitorModalInitialTab('restore');
                    setIsVisitorProfileModalOpen(true);
                  }}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer font-semibold text-xs"
                >
                  Restore Account
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsLoginRequiredPopupOpen(false);
                    setVisitorModalInitialTab('create');
                    setIsVisitorProfileModalOpen(true);
                  }}
                  className="px-3.5 py-1.5 rounded-lg bg-[#243346] hover:bg-[#1a2533] text-white font-bold cursor-pointer text-xs"
                >
                  Create Account
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* VISITOR MESSAGING PROFILE / LOGIN MODAL                  */}
        {/* ======================================================== */}
        <VisitorProfileModal
          isOpen={isVisitorProfileModalOpen}
          onClose={() => setIsVisitorProfileModalOpen(false)}
          currentProfile={visitorProfile}
          onSave={handleSaveVisitorProfile}
          onRestoreSession={handleRestoreSessionById}
          visitorId={visitorId}
          isMandatory={false}
          isLoggedIn={isVisitorLoggedIn}
          initialTab={visitorModalInitialTab}
        />

        {/* ======================================================== */}
        {/* RESUME / CONTINUE CONVERSATION MODAL (VISITOR RECONNECT)  */}
        {/* Enables visitor to continue chat even after leaving group */}
        {/* ======================================================== */}
        {isResumeModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-xs animate-fade-in font-sans">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 max-w-md w-full p-5 relative">
              <button
                type="button"
                onClick={() => {
                  setIsResumeModalOpen(false);
                  setResumeError(null);
                }}
                className="absolute right-4 top-4 p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>

              <div className="flex items-center gap-2.5 mb-3">
                <div className="w-9 h-9 rounded-full bg-cyan-100 text-cyan-800 flex items-center justify-center shrink-0">
                  <History className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-950">Restore Session / Recover History</h3>
                  <p className="text-xs text-slate-500">Recover your complete message history from cloud database</p>
                </div>
              </div>

              <p className="text-xs text-slate-600 mb-3.5 leading-relaxed">
                Enter your unique <strong>Visitor ID</strong> to query Supabase directly, load your complete message history, and reconnect your live Realtime stream.
              </p>

              {/* Current Visitor Session Chip */}
              <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 mb-4 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-slate-500 font-semibold">
                  <span>YOUR CURRENT VISITOR ID:</span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(visitorId);
                      setCopiedVisitorId(true);
                      setTimeout(() => setCopiedVisitorId(false), 2500);
                    }}
                    className="inline-flex items-center gap-1 text-cyan-700 hover:text-cyan-900 font-bold cursor-pointer"
                  >
                    {copiedVisitorId ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-600" />
                        <span>Copied!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>Copy ID</span>
                      </>
                    )}
                  </button>
                </div>
                <code className="block text-xs font-mono font-bold text-slate-800 select-all bg-white px-2 py-1 rounded border border-slate-200 truncate">
                  {visitorId || 'No active Visitor ID yet'}
                </code>
              </div>

              <form onSubmit={handleResumeConversation} className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Enter Unique Visitor ID:
                  </label>
                  <input
                    type="text"
                    value={resumeInput}
                    onChange={(e) => setResumeInput(e.target.value)}
                    placeholder="e.g. visitor_7c3a0..."
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl text-xs sm:text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-cyan-600 font-mono"
                    autoFocus
                  />
                </div>

                {resumeError && (
                  <p className="text-xs text-rose-600 font-medium bg-rose-50 p-2.5 rounded-lg border border-rose-200">
                    {resumeError}
                  </p>
                )}

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsResumeModalOpen(false);
                      setResumeError(null);
                    }}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer font-medium text-xs"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 rounded-lg bg-cyan-700 hover:bg-cyan-800 text-white font-bold cursor-pointer text-xs flex items-center gap-1.5 shadow-sm"
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>Restore Session / Recover History</span>
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* DELETE CONVERSATION CONFIRMATION MODAL (OWNER ONLY)       */}
        {/* ======================================================== */}
        {deletingConv && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs animate-fade-in font-sans">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 max-w-sm w-full p-5 relative">
              <button
                onClick={() => setDeletingConv(null)}
                className="absolute right-4 top-4 p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>

              <div className="flex items-center gap-2.5 mb-3">
                <div className="w-9 h-9 rounded-full bg-red-100 text-red-600 flex items-center justify-center shrink-0">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-950">
                    {deletingConv.messages && deletingConv.messages.length > 0 ? 'Delete Inquiry Thread?' : 'Reset Inquiry Channel?'}
                  </h3>
                  <p className="text-[11px] text-slate-500 truncate font-semibold">
                    {deletingConv.visitorName ? `${deletingConv.visitorName} (${deletingConv.defaultLabel})` : (deletingConv.customName ? `${deletingConv.customName} (${deletingConv.defaultLabel})` : deletingConv.defaultLabel)}
                  </p>
                </div>
              </div>

              <p className="text-xs text-slate-600 mb-4 leading-relaxed">
                {deletingConv.messages && deletingConv.messages.length > 0 ? (
                  <>
                    Are you sure you want to permanently delete this inquiry (<strong>{deletingConv.visitorName || deletingConv.customName || deletingConv.defaultLabel}</strong>) and all its {deletingConv.messages.length} message{deletingConv.messages.length === 1 ? '' : 's'}? This cannot be undone.
                  </>
                ) : (
                  <>
                    Are you sure you want to reset this inquiry session and clear all unsent message drafts and attachments?
                  </>
                )}
              </p>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isDeletingChat}
                  onClick={() => setDeletingConv(null)}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer font-medium text-xs disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isDeletingChat}
                  onClick={handleConfirmDelete}
                  className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-bold cursor-pointer text-xs flex items-center gap-1.5 disabled:opacity-50 transition-colors shadow-xs"
                >
                  {isDeletingChat ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Deleting...</span>
                    </>
                  ) : (
                    <>
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{deletingConv.messages && deletingConv.messages.length > 0 ? 'Delete Permanently' : 'Reset & Clear'}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* FULL-SCREEN CHAT IMAGE LIGHTBOX MODAL                     */}
        {/* ======================================================== */}
        {selectedChatImage && (
          <div className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4 animate-fade-in">
            <div className="relative max-w-4xl w-full max-h-[90vh] flex flex-col items-center justify-center">
              <button
                onClick={() => setSelectedChatImage(null)}
                className="absolute -top-10 right-0 p-2 text-slate-300 hover:text-white transition-colors cursor-pointer"
                title="Close Lightbox"
              >
                <X className="w-6 h-6" />
              </button>
              <img
                src={selectedChatImage}
                alt="Shared Image Full Resolution"
                className="max-h-[80vh] max-w-full object-contain rounded-2xl border border-slate-700 shadow-2xl"
              />
              <div className="mt-3 flex items-center gap-3">
                <a
                  href={selectedChatImage}
                  download="shared_image.png"
                  aria-label="Download image"
                  title="Download image"
                  className="w-9 h-9 rounded-xl bg-[#243346] hover:bg-[#1a2533] text-white flex items-center justify-center shadow-md cursor-pointer transition-colors"
                >
                  <Download className="w-4 h-4" />
                </a>
                <button
                  onClick={() => setSelectedChatImage(null)}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold cursor-pointer transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
};
