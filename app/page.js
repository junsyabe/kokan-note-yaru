"use client";

import { useState, useEffect, useCallback, useMemo, useRef, Fragment } from "react";
import { supabase } from "../lib/supabaseClient";

const AUTHOR_COLORS = ["#2D6A93", "#93445B", "#4C7A5D", "#8B5FA0", "#B9762F", "#3E6B6B"];
const WEEKDAY_KANJI = ["日", "月", "火", "水", "木", "金", "土"];
const PAGE_SIZE = 10;
const NOTIFICATION_PAGE_SIZE = 10;
const NEW_ENTRY_DRAFT_KEY = "draft:new-entry";
const DEFAULT_REACTION_EMOJIS = ["❤️", "👍", "😂", "🎉", "😢"];
const INVITE_CODE = process.env.NEXT_PUBLIC_INVITE_CODE || "";
const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY || "";

function urlBase64ToUint8Array(base64String) {
  // Defensive cleanup: env vars pasted into a dashboard commonly pick up
  // surrounding quotes or stray whitespace, which makes atob() throw
  // "The string contains invalid characters" instead of a useful error.
  const cleaned = base64String.trim().replace(/^['"]+|['"]+$/g, "");
  const padding = "=".repeat((4 - (cleaned.length % 4)) % 4);
  const base64 = (cleaned + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function colorForName(name) {
  if (!name) return AUTHOR_COLORS[0];
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  return AUTHOR_COLORS[sum % AUTHOR_COLORS.length];
}

function formatDateStamp(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const wd = WEEKDAY_KANJI[d.getDay()];
  return { main: `${m}/${day}`, weekday: wd };
}

function formatDateStampWithYear(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const y = d.getFullYear();
  const wd = WEEKDAY_KANJI[d.getDay()];
  return { main: `${y}/${d.getMonth() + 1}/${d.getDate()}`, weekday: wd };
}

// List-mode row label: title if there is one, otherwise a short snippet of
// the body. content_preview comes from the lightweight RPC fetch (already
// server-truncated); content is whatever we may already have client-side
// (e.g. after this entry was previously expanded).
function listRowLabel(entry) {
  if (entry.title) return entry.title;
  const source = entry.content_preview || entry.content || "";
  return source.slice(0, 15);
}

// Simple relative time for the notifications list — doesn't need to be
// exact, just a quick sense of how long ago.
function formatRelativeTime(iso) {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return "たった今";
  if (diffMin < 60) return `${diffMin}分前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}時間前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `${diffDay}日前`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth}ヶ月前`;
  return `${Math.floor(diffMonth / 12)}年前`;
}

function stampRotation(dateStr) {
  let h = 0;
  for (let i = 0; i < dateStr.length; i++) h = (h * 31 + dateStr.charCodeAt(i)) % 7;
  return h - 3;
}

function formatTime(entryDate, createdAtIso) {
  const created = new Date(createdAtIso);
  if (!entryDate || Number.isNaN(created.getTime())) return "";
  const mm = String(created.getMinutes()).padStart(2, "0");

  const createdDateStr = dateStrFromDate(created);
  if (createdDateStr === entryDate) {
    return `${String(created.getHours()).padStart(2, "0")}:${mm}`;
  }

  const entryMidnight = new Date(entryDate + "T00:00:00");
  const createdMidnight = new Date(created.getFullYear(), created.getMonth(), created.getDate());
  const diffDays = Math.round((createdMidnight - entryMidnight) / 86400000);

  // Only true "wrote it after midnight" carries over; an entry backdated
  // ahead of when it was actually posted just shows its own clock time.
  if (diffDays <= 0) {
    return `${String(created.getHours()).padStart(2, "0")}:${mm}`;
  }

  const carriedHour = diffDays * 24 + created.getHours();
  return `${formatDateStamp(entryDate).main} ${String(carriedHour).padStart(2, "0")}:${mm}`;
}

function formatCommentTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${formatDateStamp(dateStrFromDate(d)).main} ${hh}:${mm}`;
}

function dateStrFromDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function todayStr() {
  return dateStrFromDate(new Date());
}

// Profile calendar grid for a given month, as full weeks (Sun-first),
// padded with null on either end to complete the first/last row. Each
// day's 'YYYY-MM-DD' key is built from the year/month/day numbers directly
// rather than via new Date('YYYY-MM-DD'), which parses as UTC and can land
// on the wrong local day.
function buildCalendarWeeks(year, month) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const startWeekday = new Date(year, month, 1).getDay();
  const cells = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let day = 1; day <= daysInMonth; day++) {
    cells.push({ day, key: `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}` });
  }
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return weeks;
}

function withDetail(message, err) {
  return err?.message ? `${message}（${err.message}）` : message;
}

// Accepts exactly one grapheme cluster that's an emoji — either a pictograph
// (covers skin-tone modifiers, ZWJ sequences, variation selectors, since
// those all attach to a base character with this property) or a flag (two
// regional-indicator code points forming one cluster).
function isSingleEmoji(str) {
  if (!str || typeof Intl === "undefined" || !Intl.Segmenter) return false;
  const segments = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(str));
  if (segments.length !== 1) return false;
  const grapheme = segments[0].segment;
  return /\p{Extended_Pictographic}/u.test(grapheme) || /^\p{Regional_Indicator}\p{Regional_Indicator}$/u.test(grapheme);
}

// The quick-pick row in the reaction picker: the user's own 5 most
// recently-used distinct emoji (across all communities — this is a
// personal habit, not something that needs per-community scoping), newest
// first. Best-effort — on any failure the caller just keeps the default set.
async function fetchRecentReactionEmojis(userId) {
  const { data, error } = await supabase
    .from("reactions")
    .select("emoji, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error || !data) return [];
  const seen = new Set();
  const recent = [];
  for (const r of data) {
    if (seen.has(r.emoji)) continue;
    seen.add(r.emoji);
    recent.push(r.emoji);
    if (recent.length === 5) break;
  }
  return recent;
}

// Groups an entry's flat reaction rows into one chip per emoji, in the
// order each emoji first appears, with the reacting user ids (in order,
// for rendering an avatar per person) and whether the current user is
// among them.
function groupReactions(reactions, userId) {
  const order = [];
  const byEmoji = {};
  (reactions || []).forEach((r) => {
    if (!byEmoji[r.emoji]) {
      byEmoji[r.emoji] = { emoji: r.emoji, mine: false, userIds: [] };
      order.push(r.emoji);
    }
    byEmoji[r.emoji].userIds.push(r.user_id);
    if (r.user_id === userId) byEmoji[r.emoji].mine = true;
  });
  return order.map((emoji) => byEmoji[emoji]);
}

// Draft autosave: best-effort, so a private-mode/quota failure just means
// no draft persists rather than breaking the form.
function loadDraft(key) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveDraft(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

function clearDraft(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

// Grows a textarea to fit its content: collapse to 'auto' first so
// scrollHeight reflects a shrink too (not just growth), then snap to it.
function autoGrowTextarea(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

// On focus, once the on-screen keyboard has finished animating in, bring
// the textarea's top edge into view and re-settle its height against the
// (by then updated) --vvh-based max-height.
function handleEntryTextareaFocus(e) {
  const el = e.target;
  setTimeout(() => {
    el.scrollIntoView({ block: "start", behavior: "smooth" });
    autoGrowTextarea(el);
  }, 300);
}

function CommunityJoinCreateForm({
  joinCode,
  onJoinCodeChange,
  onJoin,
  joining,
  joinError,
  createName,
  onCreateNameChange,
  onCreate,
  creating,
  createError,
  createdInfo,
  onCopy,
}) {
  return (
    <div className="konote-community-form">
      <div className="konote-community-section">
        <label className="konote-field-label">招待コードで参加</label>
        <div className="konote-community-row">
          <input
            className="konote-auth-input"
            value={joinCode}
            onChange={(e) => onJoinCodeChange(e.target.value)}
            placeholder="招待コードを入力"
          />
          <button className="konote-community-btn" onClick={onJoin} disabled={joining || !joinCode.trim()}>
            {joining ? "参加中…" : "参加"}
          </button>
        </div>
        {joinError && <p className="konote-error">{joinError}</p>}
      </div>

      <div className="konote-community-divider">または</div>

      <div className="konote-community-section">
        <label className="konote-field-label">新しいコミュニティを作る</label>
        <div className="konote-community-row">
          <input
            className="konote-auth-input"
            value={createName}
            onChange={(e) => onCreateNameChange(e.target.value)}
            placeholder="コミュニティ名"
            maxLength={30}
          />
          <button className="konote-community-btn" onClick={onCreate} disabled={creating || !createName.trim()}>
            {creating ? "作成中…" : "作成"}
          </button>
        </div>
        {createError && <p className="konote-error">{createError}</p>}
      </div>

      {createdInfo && (
        <div className="konote-community-created">
          <p className="konote-community-created-label">「{createdInfo.name}」を作成しました</p>
          <label className="konote-field-label">招待コード</label>
          <div className="konote-community-row">
            <input className="konote-auth-input" value={createdInfo.invite_code} readOnly />
            <button type="button" className="konote-community-btn" onClick={() => onCopy(createdInfo.invite_code)}>
              コピー
            </button>
          </div>
          <label className="konote-field-label">招待リンク</label>
          <div className="konote-community-row">
            <input className="konote-auth-input" value={createdInfo.link} readOnly />
            <button type="button" className="konote-community-btn" onClick={() => onCopy(createdInfo.link)}>
              コピー
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function HomePage() {
  const [session, setSession] = useState(undefined); // undefined = checking, null = signed out
  const [mode, setMode] = useState("login"); // 'login' | 'signup'
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [inviteInput, setInviteInput] = useState("");
  const [authError, setAuthError] = useState(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authNotice, setAuthNotice] = useState(null);

  // Which signed-out screen to show: the normal login/signup card, the
  // "forgot password" request form, or the "set a new password" screen
  // reached from the email link (see the PASSWORD_RECOVERY handling below).
  const [authView, setAuthView] = useState("login");
  const [resetSending, setResetSending] = useState(false);
  const [resetNotice, setResetNotice] = useState(null);
  const [resetError, setResetError] = useState(null);
  const [resetCooldownUntil, setResetCooldownUntil] = useState(0);
  const [resetCooldownRemaining, setResetCooldownRemaining] = useState(0);
  const [newPassword, setNewPassword] = useState("");
  const [newPasswordConfirm, setNewPasswordConfirm] = useState("");
  const [recoverySaving, setRecoverySaving] = useState(false);
  const [recoveryError, setRecoveryError] = useState(null);
  const [recoveryNotice, setRecoveryNotice] = useState(null);
  const [recoveryLinkExpired, setRecoveryLinkExpired] = useState(false);

  const [entries, setEntries] = useState([]);
  const entriesRef = useRef(entries);
  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);
  const [entriesLoading, setEntriesLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [expandedEntryIds, setExpandedEntryIds] = useState(() => new Set());
  const expandedEntryIdsRef = useRef(expandedEntryIds);
  useEffect(() => {
    expandedEntryIdsRef.current = expandedEntryIds;
  }, [expandedEntryIds]);
  const [expandingEntryId, setExpandingEntryId] = useState(null);
  const [errorMsg, setErrorMsg] = useState(null);
  const [selectedAuthor, setSelectedAuthor] = useState(null);
  const [selectedDate, setSelectedDate] = useState(null);
  const [showDateFilter, setShowDateFilter] = useState(false);
  const [dateFilterDraft, setDateFilterDraft] = useState(todayStr());

  const [showForm, setShowForm] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newDate, setNewDate] = useState(todayStr());
  const newContentRef = useRef(null);
  const [posting, setPosting] = useState(false);

  const [commentDrafts, setCommentDrafts] = useState({});
  const [postingComment, setPostingComment] = useState({});

  const [editingEntryId, setEditingEntryId] = useState(null);
  const [editEntryTitleDraft, setEditEntryTitleDraft] = useState("");
  const [editEntryDraft, setEditEntryDraft] = useState("");
  const [editEntryDateDraft, setEditEntryDateDraft] = useState("");
  const [savingEntryEdit, setSavingEntryEdit] = useState(false);
  const editEntryTextareaRef = useRef(null);
  const [editEntryAvailableCommunities, setEditEntryAvailableCommunities] = useState([]);
  const [editEntryExtraCommunityIds, setEditEntryExtraCommunityIds] = useState([]);
  const [confirmAddCommunities, setConfirmAddCommunities] = useState(false);
  const [addedCommunitiesNotice, setAddedCommunitiesNotice] = useState(null);

  const [editingCommentId, setEditingCommentId] = useState(null);
  const [editCommentDraft, setEditCommentDraft] = useState("");
  const [savingCommentEdit, setSavingCommentEdit] = useState(false);

  const [confirmDeleteEntryId, setConfirmDeleteEntryId] = useState(null);
  const [deletingEntry, setDeletingEntry] = useState(false);
  const [confirmDeleteCommentId, setConfirmDeleteCommentId] = useState(null);
  const [deletingComment, setDeletingComment] = useState(false);

  const [reactionPickerEntryId, setReactionPickerEntryId] = useState(null);
  const [reactionCustomInputOpen, setReactionCustomInputOpen] = useState(false);
  const [reactionEmojiDraft, setReactionEmojiDraft] = useState("");
  const [recentReactionEmojis, setRecentReactionEmojis] = useState([]);

  const [profileTarget, setProfileTarget] = useState(null);
  const [profileStats, setProfileStats] = useState({ count: 0 });
  const [profileStatsLoading, setProfileStatsLoading] = useState(false);
  const [profilePage, setProfilePage] = useState("record");
  const [calendarMonth, setCalendarMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const [displayNameOverride, setDisplayNameOverride] = useState(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState(null);

  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushStatus, setPushStatus] = useState(null);
  const [confirmResetPush, setConfirmResetPush] = useState(false);
  const [resettingPush, setResettingPush] = useState(false);
  const [showNotificationSettingsModal, setShowNotificationSettingsModal] = useState(false);
  const [notificationPrefs, setNotificationPrefs] = useState({
    push_entry: true,
    push_comment: true,
    push_update: false,
    push_reaction: false,
  });
  const [notificationPrefsError, setNotificationPrefsError] = useState(null);

  const [myCommunities, setMyCommunities] = useState([]);
  const [communitiesLoading, setCommunitiesLoading] = useState(true);
  const [currentCommunityId, setCurrentCommunityId] = useState(null);
  const [communityMembers, setCommunityMembers] = useState([]);
  const [showMembersModal, setShowMembersModal] = useState(false);
  const [showNotificationsModal, setShowNotificationsModal] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [notificationsLoadingMore, setNotificationsLoadingMore] = useState(false);
  const [hasMoreNotifications, setHasMoreNotifications] = useState(false);
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);
  const [confirmLeaveCommunity, setConfirmLeaveCommunity] = useState(false);
  const [confirmLeaveLastMember, setConfirmLeaveLastMember] = useState(false);
  const [leavingCommunity, setLeavingCommunity] = useState(false);
  const [editingCommunityName, setEditingCommunityName] = useState(false);
  const [communityNameDraft, setCommunityNameDraft] = useState("");
  const [savingCommunityName, setSavingCommunityName] = useState(false);
  const [communityNameError, setCommunityNameError] = useState(null);

  const [showCommunityModal, setShowCommunityModal] = useState(false);
  const [joinCodeInput, setJoinCodeInput] = useState("");
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState(null);
  const [createNameInput, setCreateNameInput] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState(null);
  const [createdInfo, setCreatedInfo] = useState(null);

  const [postCommunityIds, setPostCommunityIds] = useState([]);

  const [pendingJumpEntryId, setPendingJumpEntryId] = useState(null);
  const [highlightEntryId, setHighlightEntryId] = useState(null);

  // --- auth bootstrap ---
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: listener } = supabase.auth.onAuthStateChange((event, sess) => {
      // A password-recovery email link signs the user in (sess becomes
      // truthy) specifically so updateUser() can work — without this
      // check that would otherwise just land them in the normal diary
      // screen instead of letting them set a new password.
      if (event === "PASSWORD_RECOVERY") {
        setAuthView("recovery");
      }
      setSession(sess);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  // Fallback for the same case: if this effect's listener wasn't attached
  // yet when the recovery link's redirect fired the event, a recovery
  // link still leaves `type=recovery` in the URL (hash for the implicit
  // flow this app uses, but checked in the query too just in case) to
  // catch it here instead.
  useEffect(() => {
    const hash = window.location.hash || "";
    const search = window.location.search || "";
    if (hash.includes("type=recovery") || search.includes("type=recovery")) {
      setAuthView("recovery");
    }
  }, []);

  // Password-reset resend cooldown: ticks once a second while active, and
  // stops itself once it reaches zero.
  useEffect(() => {
    if (!resetCooldownUntil) return;
    const update = () => {
      const remaining = Math.max(0, Math.ceil((resetCooldownUntil - Date.now()) / 1000));
      setResetCooldownRemaining(remaining);
      return remaining;
    };
    if (update() <= 0) return;
    const interval = setInterval(() => {
      if (update() <= 0) clearInterval(interval);
    }, 1000);
    return () => clearInterval(interval);
  }, [resetCooldownUntil]);

  const myName =
    displayNameOverride || session?.user?.user_metadata?.display_name || session?.user?.email || "";

  // Reset any in-progress rename/notification UI whenever the profile
  // modal's target changes (closed, or switched to viewing someone else).
  useEffect(() => {
    setEditingName(false);
    setNameError(null);
    setPushStatus(null);
    setConfirmResetPush(false);
  }, [profileTarget]);

  // Reset any in-progress "leave community" confirmation when the members
  // modal is closed or reopened.
  useEffect(() => {
    setConfirmLeaveCommunity(false);
    setConfirmLeaveLastMember(false);
    setEditingCommunityName(false);
    setCommunityNameError(null);
  }, [showMembersModal]);

  // --- communities ---
  const loadMyCommunities = useCallback(async () => {
    const { data, error } = await supabase
      .from("community_members")
      .select("community_id, communities(id, name, invite_code, created_by, created_at)")
      .eq("user_id", session.user.id);
    if (error) {
      setErrorMsg(withDetail("コミュニティ一覧の読み込みに失敗しました。", error));
    } else {
      setErrorMsg(null);
      const list = (data || [])
        .map((row) => row.communities)
        .filter(Boolean)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      setMyCommunities(list);
      setCurrentCommunityId((prev) => (prev && list.some((c) => c.id === prev) ? prev : list[0]?.id || null));
    }
    setCommunitiesLoading(false);
  }, [session]);

  useEffect(() => {
    if (!session) return;
    setCommunitiesLoading(true);
    loadMyCommunities();
  }, [session, loadMyCommunities]);

  const handleJoinByCode = async (codeOverride) => {
    const code = (codeOverride ?? joinCodeInput).trim();
    if (!code) return;
    setJoining(true);
    setJoinError(null);
    try {
      const { data, error } = await supabase.rpc("join_community_by_code", { code });
      if (error) throw error;
      setJoinCodeInput("");
      setShowCommunityModal(false);
      await loadMyCommunities();
      if (data) setCurrentCommunityId(data);
    } catch (err) {
      setJoinError(withDetail("招待コードが見つかりませんでした。", err));
    } finally {
      setJoining(false);
    }
  };

  const handleCreateCommunity = async () => {
    const name = createNameInput.trim();
    if (!name) return;
    setCreating(true);
    setCreateError(null);
    try {
      const { data, error } = await supabase.rpc("create_community", { community_name: name });
      if (error) throw error;
      const created = data && data[0];
      if (!created) throw new Error("empty response");
      const link = `${window.location.origin}${window.location.pathname}?invite=${created.invite_code}`;
      setCreatedInfo({ name, invite_code: created.invite_code, link });
      setCreateNameInput("");
      await loadMyCommunities();
      setCurrentCommunityId(created.id);
    } catch (err) {
      setCreateError(withDetail("コミュニティの作成に失敗しました。", err));
    } finally {
      setCreating(false);
    }
  };

  const handleCopyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (err) {
      // clipboard access can be blocked (permissions/non-secure context); nothing to do
    }
  };

  // Leaving a community: check membership count first, since the last
  // member leaving needs an extra "this deletes the whole community"
  // warning rather than a plain leave.
  const handleConfirmLeaveCommunity = async () => {
    if (!currentCommunityId) return;
    setLeavingCommunity(true);
    const { count, error: countError } = await supabase
      .from("community_members")
      .select("user_id", { count: "exact", head: true })
      .eq("community_id", currentCommunityId);
    if (countError) {
      setLeavingCommunity(false);
      setErrorMsg(withDetail("メンバー数の確認に失敗しました。", countError));
      return;
    }
    if ((count || 0) > 1) {
      await leaveCommunityNow(false);
    } else {
      setLeavingCommunity(false);
      setConfirmLeaveLastMember(true);
    }
  };

  const leaveCommunityNow = async (deleteCommunityToo) => {
    if (!currentCommunityId) return;
    setLeavingCommunity(true);
    if (deleteCommunityToo) {
      // Delete the community itself rather than the membership row first:
      // community_members/entry_communities/comments all cascade from this,
      // so there's no in-between moment where our own membership is already
      // gone and a member-scoped RLS policy on `communities` would then
      // reject the delete.
      const { error: communityError } = await supabase.from("communities").delete().eq("id", currentCommunityId);
      if (communityError) {
        setLeavingCommunity(false);
        setErrorMsg(withDetail("コミュニティの削除に失敗しました。", communityError));
        return;
      }
    } else {
      const { error: memberError } = await supabase
        .from("community_members")
        .delete()
        .eq("community_id", currentCommunityId)
        .eq("user_id", session.user.id);
      if (memberError) {
        setLeavingCommunity(false);
        setErrorMsg(withDetail("コミュニティからの退出に失敗しました。", memberError));
        return;
      }
    }
    setLeavingCommunity(false);
    setConfirmLeaveCommunity(false);
    setConfirmLeaveLastMember(false);
    setShowMembersModal(false);
    await loadMyCommunities();
  };

  const startEditCommunityName = () => {
    const community = myCommunities.find((c) => c.id === currentCommunityId);
    if (!community) return;
    setCommunityNameDraft(community.name);
    setCommunityNameError(null);
    setEditingCommunityName(true);
  };

  const cancelEditCommunityName = () => {
    setEditingCommunityName(false);
    setCommunityNameDraft("");
    setCommunityNameError(null);
  };

  const saveEditCommunityName = async () => {
    const trimmed = communityNameDraft.trim();
    if (!trimmed || !currentCommunityId) return;
    setSavingCommunityName(true);
    setCommunityNameError(null);
    const { error } = await supabase.from("communities").update({ name: trimmed }).eq("id", currentCommunityId);
    setSavingCommunityName(false);
    if (error) {
      setCommunityNameError(withDetail("コミュニティ名の変更に失敗しました。", error));
      return;
    }
    setMyCommunities((prev) => prev.map((c) => (c.id === currentCommunityId ? { ...c, name: trimmed } : c)));
    setEditingCommunityName(false);
    setCommunityNameDraft("");
  };

  // Auto-join via a shared ?invite=CODE link, once communities have loaded.
  useEffect(() => {
    if (!session || communitiesLoading) return;
    const code = new URLSearchParams(window.location.search).get("invite");
    if (!code) return;
    handleJoinByCode(code).then(() => {
      const url = new URL(window.location.href);
      url.searchParams.delete("invite");
      window.history.replaceState({}, "", url.toString());
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, communitiesLoading]);

  // --- push notification deep link (jump to a specific entry) ---
  const jumpToEntry = useCallback(
    (entryId, communityId) => {
      if (!entryId) return;
      if (communityId && communityId !== currentCommunityId && myCommunities.some((c) => c.id === communityId)) {
        setCurrentCommunityId(communityId);
      }
      setSelectedAuthor(null);
      setSelectedDate(null);
      setPendingJumpEntryId(entryId);
    },
    [currentCommunityId, myCommunities]
  );

  // ?entry=ID&community=ID from a tapped push notification (a fresh tab
  // opened by the service worker, or a direct link).
  useEffect(() => {
    if (!session || communitiesLoading) return;
    const params = new URLSearchParams(window.location.search);
    const entryParam = params.get("entry");
    if (!entryParam) return;
    jumpToEntry(entryParam, params.get("community"));
    const url = new URL(window.location.href);
    url.searchParams.delete("entry");
    url.searchParams.delete("community");
    window.history.replaceState({}, "", url.toString());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, communitiesLoading]);

  // Same notification tap, but the app was already open in this tab — the
  // service worker posts the target here instead of doing a full navigation.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const handler = (event) => {
      if (event.data?.type === "notification-click") {
        jumpToEntry(event.data.entryId, event.data.communityId);
      }
    };
    navigator.serviceWorker.addEventListener("message", handler);
    return () => navigator.serviceWorker.removeEventListener("message", handler);
  }, [jumpToEntry]);

  // Once the target community's first page has loaded, make sure the
  // entry is actually in `entries` (fetching it individually if it fell
  // outside the loaded page), then scroll to it and flash a highlight.
  useEffect(() => {
    if (!pendingJumpEntryId || entriesLoading) return;
    if (entries.some((e) => e.id === pendingJumpEntryId)) {
      const el = document.getElementById(`konote-entry-${pendingJumpEntryId}`);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightEntryId(pendingJumpEntryId);
      const targetId = pendingJumpEntryId;
      setTimeout(() => setHighlightEntryId((cur) => (cur === targetId ? null : cur)), 2000);
      setPendingJumpEntryId(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const { data: entry } = await supabase.from("diary_entries").select("*").eq("id", pendingJumpEntryId).single();
      if (cancelled) return;
      if (!entry) {
        setPendingJumpEntryId(null);
        return;
      }
      const { data: comments } = await supabase
        .from("comments")
        .select("*")
        .eq("entry_id", pendingJumpEntryId)
        .eq("community_id", currentCommunityId)
        .order("created_at", { ascending: true });
      if (cancelled) return;
      setEntries((prev) =>
        prev.some((e) => e.id === entry.id) ? prev : [...prev, { ...entry, comments: comments || [] }]
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [pendingJumpEntryId, entries, entriesLoading, currentCommunityId]);

  // --- in-app notifications (bell icon + modal) ---
  useEffect(() => {
    if (!session) return;
    supabase
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("user_id", session.user.id)
      .is("read_at", null)
      .then(({ count, error }) => {
        if (!error) setUnreadNotificationCount(count || 0);
      });
  }, [session]);

  // New notifications bump the badge immediately; the modal re-fetches its
  // own list fresh each time it's opened, so there's nothing else to sync.
  useEffect(() => {
    if (!session) return;
    const channel = supabase
      .channel(`notifications-${session.user.id}`)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "notifications",
          filter: `user_id=eq.${session.user.id}`,
        },
        () => setUnreadNotificationCount((c) => c + 1)
      )
      .subscribe();
    return () => supabase.removeChannel(channel);
  }, [session]);

  const handleOpenNotifications = async () => {
    setShowNotificationsModal(true);
    setNotificationsLoading(true);
    setNotifications([]);
    setHasMoreNotifications(false);
    const { data, error } = await supabase
      .from("notifications")
      .select("*")
      .eq("user_id", session.user.id)
      .order("created_at", { ascending: false })
      .limit(NOTIFICATION_PAGE_SIZE);
    setNotificationsLoading(false);
    if (error) {
      setErrorMsg(withDetail("通知の読み込みに失敗しました。", error));
      return;
    }
    setNotifications(data || []);
    setHasMoreNotifications((data || []).length === NOTIFICATION_PAGE_SIZE);

    // Mark every unread notification as read, not just the first page shown
    // here — pages loaded later via pagination should come back already
    // read, since they were part of the same "opened the modal" moment.
    const now = new Date().toISOString();
    const { error: readError } = await supabase
      .from("notifications")
      .update({ read_at: now })
      .eq("user_id", session.user.id)
      .is("read_at", null);
    if (!readError) {
      setUnreadNotificationCount(0);
      setNotifications((prev) => prev.map((n) => (n.read_at ? n : { ...n, read_at: now })));
    }
  };

  const loadMoreNotifications = useCallback(async () => {
    if (notificationsLoadingMore || !hasMoreNotifications || !session || notifications.length === 0) return;
    setNotificationsLoadingMore(true);
    const cursor = notifications[notifications.length - 1].created_at;
    const { data, error } = await supabase
      .from("notifications")
      .select("*")
      .eq("user_id", session.user.id)
      .order("created_at", { ascending: false })
      .lt("created_at", cursor)
      .limit(NOTIFICATION_PAGE_SIZE);
    setNotificationsLoadingMore(false);
    if (error) {
      setErrorMsg(withDetail("通知の読み込みに失敗しました。", error));
      return;
    }
    setNotifications((prev) => [...prev, ...(data || [])]);
    setHasMoreNotifications((data || []).length === NOTIFICATION_PAGE_SIZE);
  }, [notificationsLoadingMore, hasMoreNotifications, session, notifications]);

  const notificationSentinelRef = useRef(null);
  useEffect(() => {
    const el = notificationSentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (observed) => {
        if (observed[0].isIntersecting) loadMoreNotifications();
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMoreNotifications]);

  const handleNotificationClick = (notification) => {
    setShowNotificationsModal(false);
    jumpToEntry(notification.entry_id, notification.community_id);
  };

  // --- data loading (paginated) ---
  // Names -> ids for the currently-selected author filter (server-side
  // filtering needs author_id; the chips themselves are keyed by
  // display_name for backward compat with the rest of the UI).
  const selectedAuthorId = useMemo(() => {
    if (!selectedAuthor) return null;
    return communityMembers.find((m) => m.display_name === selectedAuthor)?.user_id || null;
  }, [selectedAuthor, communityMembers]);

  // While a friend or date filter is active, the feed switches to a
  // lightweight one-line-per-entry list (see fetchEntriesPageLite) instead
  // of the full card feed, to cut down on data transferred for a filtered
  // browse.
  const isListMode = Boolean(selectedAuthorId || selectedDate);

  // Lightweight page fetch for list mode: no comments, and no raw `content`
  // (which has no length cap) — just a short server-truncated preview via
  // the get_entry_list_page RPC, for entries that don't have a title.
  const fetchEntriesPageLite = useCallback(async (communityId, authorId, entryDate, cursor) => {
    const { data, error } = await supabase.rpc("get_entry_list_page", {
      p_community_id: communityId,
      p_author_id: authorId || null,
      p_entry_date: entryDate || null,
      p_cursor: cursor || null,
      p_limit: PAGE_SIZE,
    });
    if (error) throw error;
    return (data || []).map((e) => ({ ...e, comments: [], reactions: [], lite: true }));
  }, []);

  const fetchEntriesPage = useCallback(async (communityId, authorId, entryDate, cursor) => {
    let query = supabase
      .from("diary_entries")
      .select("*, entry_communities!inner(community_id)")
      .eq("entry_communities.community_id", communityId)
      .order("created_at", { ascending: false })
      .limit(PAGE_SIZE);
    if (authorId) query = query.eq("author_id", authorId);
    if (entryDate) query = query.eq("entry_date", entryDate);
    if (cursor) query = query.lt("created_at", cursor);
    const { data: entryRows, error: entryErr } = await query;
    if (entryErr) throw entryErr;
    const ids = (entryRows || []).map((e) => e.id);
    let commentRows = [];
    let reactionRows = [];
    if (ids.length > 0) {
      // A single entry can be shared into several communities, so comments
      // on it are scoped per-community too — without this filter, a
      // comment left in community B would leak into community A's view of
      // the same entry. Reactions follow the same per-community scoping.
      const [{ data: commentData, error: commentErr }, { data: reactionData, error: reactionErr }] =
        await Promise.all([
          supabase
            .from("comments")
            .select("*")
            .in("entry_id", ids)
            .eq("community_id", communityId)
            .order("created_at", { ascending: true }),
          supabase.from("reactions").select("*").in("entry_id", ids).eq("community_id", communityId),
        ]);
      if (commentErr) throw commentErr;
      if (reactionErr) throw reactionErr;
      commentRows = commentData || [];
      reactionRows = reactionData || [];
    }
    const byEntry = {};
    commentRows.forEach((c) => {
      if (!byEntry[c.entry_id]) byEntry[c.entry_id] = [];
      byEntry[c.entry_id].push(c);
    });
    const reactionsByEntry = {};
    reactionRows.forEach((r) => {
      if (!reactionsByEntry[r.entry_id]) reactionsByEntry[r.entry_id] = [];
      reactionsByEntry[r.entry_id].push(r);
    });
    return (entryRows || []).map((e) => ({
      ...e,
      comments: byEntry[e.id] || [],
      reactions: reactionsByEntry[e.id] || [],
    }));
  }, []);

  // Full detail for a batch of entry ids, keyed by id — used to re-fetch
  // whichever entries are currently expanded in list mode, since a lite
  // list refresh (see loadEntries) only returns the collapsed-row shape
  // (no content/updated_at/comments/reactions) and would otherwise blank
  // out an expanded card.
  const fetchExpandedDetails = useCallback(async (entryIds, communityId) => {
    if (entryIds.length === 0) return {};
    const [
      { data: entryRows, error: entryErr },
      { data: commentRows, error: commentErr },
      { data: reactionRows, error: reactionErr },
    ] = await Promise.all([
      supabase.from("diary_entries").select("*").in("id", entryIds),
      supabase
        .from("comments")
        .select("*")
        .in("entry_id", entryIds)
        .eq("community_id", communityId)
        .order("created_at", { ascending: true }),
      supabase.from("reactions").select("*").in("entry_id", entryIds).eq("community_id", communityId),
    ]);
    if (entryErr) throw entryErr;
    if (commentErr) throw commentErr;
    if (reactionErr) throw reactionErr;
    const commentsByEntry = {};
    (commentRows || []).forEach((c) => {
      if (!commentsByEntry[c.entry_id]) commentsByEntry[c.entry_id] = [];
      commentsByEntry[c.entry_id].push(c);
    });
    const reactionsByEntry = {};
    (reactionRows || []).forEach((r) => {
      if (!reactionsByEntry[r.entry_id]) reactionsByEntry[r.entry_id] = [];
      reactionsByEntry[r.entry_id].push(r);
    });
    const byId = {};
    (entryRows || []).forEach((e) => {
      byId[e.id] = {
        ...e,
        comments: commentsByEntry[e.id] || [],
        reactions: reactionsByEntry[e.id] || [],
        lite: false,
      };
    });
    return byId;
  }, []);

  // Shared fetch for the current community/filter combination. Used both by
  // the reset effect below and by the manual/background refresh triggers
  // (visibility-resume, pull-to-refresh) further down — none of them rely
  // on realtime anymore, so this is the single place entries get (re)loaded.
  const loadEntries = useCallback(async () => {
    const rows = isListMode
      ? await fetchEntriesPageLite(currentCommunityId, selectedAuthorId, selectedDate, null)
      : await fetchEntriesPage(currentCommunityId, selectedAuthorId, selectedDate, null);

    if (isListMode) {
      // A lite refresh's rows have no content/updated_at/comments/reactions
      // — if any of them are currently expanded, keep showing their old
      // (full) data for now rather than collapsing back to the lite shape,
      // and re-fetch just those in detail right after. On failure, or
      // while that re-fetch is in flight, the old detail stays put.
      const expandedIds = expandedEntryIdsRef.current;
      const prevById = {};
      entriesRef.current.forEach((e) => {
        prevById[e.id] = e;
      });
      const merged = rows.map((r) =>
        expandedIds.has(r.id) && prevById[r.id] && !prevById[r.id].lite ? prevById[r.id] : r
      );
      setEntries(merged);
      setHasMore(rows.length === PAGE_SIZE);
      setErrorMsg(null);

      const idsToRefresh = rows.filter((r) => expandedIds.has(r.id)).map((r) => r.id);
      if (idsToRefresh.length > 0) {
        try {
          const details = await fetchExpandedDetails(idsToRefresh, currentCommunityId);
          setEntries((prev) => prev.map((e) => details[e.id] || e));
        } catch {
          // Keep whatever was already showing.
        }
      }
    } else {
      setEntries(rows);
      setHasMore(rows.length === PAGE_SIZE);
      setErrorMsg(null);
    }

    // Refreshed on the same timing as the list itself (app open, community
    // switch, filter change, visibility-resume, pull-to-refresh) — not on
    // pagination, since this doesn't depend on which page is in view. Fire
    // and forget: it's a quality-of-life suggestion list, not worth
    // blocking or erroring the entries fetch over.
    if (session) {
      fetchRecentReactionEmojis(session.user.id).then((recent) => {
        if (recent.length > 0) setRecentReactionEmojis(recent);
      });
    }
  }, [
    session,
    currentCommunityId,
    selectedAuthorId,
    selectedDate,
    isListMode,
    fetchEntriesPage,
    fetchEntriesPageLite,
    fetchExpandedDetails,
  ]);

  // Reset & fetch the first page whenever the community or a filter changes.
  useEffect(() => {
    if (!session || !currentCommunityId) {
      setEntries([]);
      setHasMore(false);
      setEntriesLoading(false);
      return;
    }
    let cancelled = false;
    setEntriesLoading(true);
    setExpandedEntryIds(new Set());
    loadEntries()
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(withDetail("日記の読み込みに失敗しました。", err));
      })
      .finally(() => {
        if (!cancelled) setEntriesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session, currentCommunityId, loadEntries]);

  // Manual/background refresh: re-run loadEntries without the full-screen
  // loading state, so the existing list stays visible while it updates.
  // Used by the visibility-resume listener and pull-to-refresh below.
  const refreshEntries = useCallback(async () => {
    if (!session || !currentCommunityId) return;
    try {
      await loadEntries();
    } catch (err) {
      setErrorMsg(withDetail("日記の読み込みに失敗しました。", err));
    }
  }, [session, currentCommunityId, loadEntries]);

  // Resume from background: the app no longer keeps a realtime subscription
  // open, so re-fetch the current list when the tab/app becomes visible
  // again instead of relying on a push that may have been missed while hidden.
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === "visible") refreshEntries();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, [refreshEntries]);

  // Tracks the actually-visible viewport height (behind the on-screen
  // keyboard on iOS, dvh doesn't shrink) in a --vvh custom property, so
  // the entry textarea's max-height (see globals.css) can stay clear of
  // the keyboard instead of growing underneath it. Falls back to 100dvh
  // itself where visualViewport isn't available.
  useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    if (!vv) {
      root.style.setProperty("--vvh", "100dvh");
      return;
    }
    const updateVvh = () => root.style.setProperty("--vvh", `${vv.height}px`);
    updateVvh();
    vv.addEventListener("resize", updateVvh);
    vv.addEventListener("scroll", updateVvh);
    return () => {
      vv.removeEventListener("resize", updateVvh);
      vv.removeEventListener("scroll", updateVvh);
    };
  }, []);

  const loadMoreEntries = useCallback(async () => {
    if (loadingMore || !hasMore || !currentCommunityId || entries.length === 0) return;
    setLoadingMore(true);
    const cursor = entries[entries.length - 1].created_at;
    try {
      const rows = isListMode
        ? await fetchEntriesPageLite(currentCommunityId, selectedAuthorId, selectedDate, cursor)
        : await fetchEntriesPage(currentCommunityId, selectedAuthorId, selectedDate, cursor);
      // Pagination only ever moves the cursor further back, so a fetched
      // row shouldn't already be in the list — this is just a defensive
      // guard against ever downgrading an already-expanded entry's full
      // data with a duplicate lite row.
      setEntries((prev) => {
        const existingIds = new Set(prev.map((e) => e.id));
        return [...prev, ...rows.filter((r) => !existingIds.has(r.id))];
      });
      setHasMore(rows.length === PAGE_SIZE);
    } catch (err) {
      setErrorMsg(withDetail("日記の読み込みに失敗しました。", err));
    }
    setLoadingMore(false);
  }, [
    loadingMore,
    hasMore,
    currentCommunityId,
    entries,
    selectedAuthorId,
    selectedDate,
    isListMode,
    fetchEntriesPage,
    fetchEntriesPageLite,
  ]);

  // List-mode row tap: fetch the full entry (content + comments) the first
  // time it's expanded, then just toggle visibility from then on.
  const toggleExpandEntry = async (entry) => {
    if (expandedEntryIds.has(entry.id)) {
      setExpandedEntryIds((prev) => {
        const next = new Set(prev);
        next.delete(entry.id);
        return next;
      });
      return;
    }
    if (!entry.lite) {
      setExpandedEntryIds((prev) => new Set(prev).add(entry.id));
      return;
    }
    setExpandingEntryId(entry.id);
    const { data: full, error: entryErr } = await supabase
      .from("diary_entries")
      .select("*")
      .eq("id", entry.id)
      .single();
    if (entryErr || !full) {
      setExpandingEntryId(null);
      setErrorMsg(withDetail("日記の読み込みに失敗しました。", entryErr));
      return;
    }
    const [{ data: comments, error: commentErr }, { data: reactions, error: reactionErr }] = await Promise.all([
      supabase
        .from("comments")
        .select("*")
        .eq("entry_id", entry.id)
        .eq("community_id", currentCommunityId)
        .order("created_at", { ascending: true }),
      supabase.from("reactions").select("*").eq("entry_id", entry.id).eq("community_id", currentCommunityId),
    ]);
    setExpandingEntryId(null);
    if (commentErr) {
      setErrorMsg(withDetail("コメントの読み込みに失敗しました。", commentErr));
      return;
    }
    if (reactionErr) {
      setErrorMsg(withDetail("リアクションの読み込みに失敗しました。", reactionErr));
      return;
    }
    setEntries((prev) =>
      prev.map((e) =>
        e.id === entry.id
          ? { ...e, ...full, comments: comments || [], reactions: reactions || [], lite: false }
          : e
      )
    );
    setExpandedEntryIds((prev) => new Set(prev).add(entry.id));
  };

  // Infinite scroll: observe a sentinel at the bottom of the list.
  const sentinelRef = useRef(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (observed) => {
        if (observed[0].isIntersecting) loadMoreEntries();
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMoreEntries]);

  // "Scroll to top" button: the feed scrolls inside .konote-page (not the
  // window — see konote-app-feed in globals.css), so a plain useRef+[]
  // effect would miss the element if this component's first render lands
  // on a different screen (loading/onboarding) before the feed mounts. A
  // callback ref re-fires this effect exactly when the node actually
  // attaches, whenever that happens to be.
  const [pageEl, setPageEl] = useState(null);
  const [showScrollTop, setShowScrollTop] = useState(false);
  useEffect(() => {
    if (!pageEl) return;
    const handleScroll = () => setShowScrollTop(pageEl.scrollTop > 400);
    handleScroll();
    pageEl.addEventListener("scroll", handleScroll, { passive: true });
    return () => pageEl.removeEventListener("scroll", handleScroll);
  }, [pageEl]);

  const scrollToTop = () => {
    pageEl?.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Pull-to-refresh: the feed scrolls inside .konote-page rather than the
  // window (see konote-app-feed above), so the browser's native
  // pull-to-refresh gesture never fires here — this tracks a downward drag
  // that starts only once the container is already scrolled to the top.
  const [pullDistance, setPullDistance] = useState(0);
  const [isPullRefreshing, setIsPullRefreshing] = useState(false);
  useEffect(() => {
    if (!pageEl) return;
    const PULL_THRESHOLD = 70;
    const MAX_PULL = 110;
    let startY = null;
    let tracking = false;
    let distance = 0;
    const reset = () => {
      startY = null;
      tracking = false;
      distance = 0;
      setPullDistance(0);
    };
    const handleTouchStart = (e) => {
      if (pageEl.scrollTop > 0) return;
      startY = e.touches[0].clientY;
      tracking = true;
    };
    const handleTouchMove = (e) => {
      if (!tracking || startY === null) return;
      if (pageEl.scrollTop > 0) {
        reset();
        return;
      }
      const delta = e.touches[0].clientY - startY;
      distance = Math.max(0, Math.min(delta, MAX_PULL));
      setPullDistance(distance);
    };
    const handleTouchEnd = () => {
      if (tracking && distance >= PULL_THRESHOLD) {
        setIsPullRefreshing(true);
        refreshEntries().finally(() => setIsPullRefreshing(false));
      }
      reset();
    };
    pageEl.addEventListener("touchstart", handleTouchStart, { passive: true });
    pageEl.addEventListener("touchmove", handleTouchMove, { passive: true });
    pageEl.addEventListener("touchend", handleTouchEnd, { passive: true });
    pageEl.addEventListener("touchcancel", reset, { passive: true });
    return () => {
      pageEl.removeEventListener("touchstart", handleTouchStart);
      pageEl.removeEventListener("touchmove", handleTouchMove);
      pageEl.removeEventListener("touchend", handleTouchEnd);
      pageEl.removeEventListener("touchcancel", reset);
    };
  }, [pageEl, refreshEntries]);

  // Membership list for the current community: used to build the friend
  // filter chips (independent of who has actually posted) and the members
  // modal.
  useEffect(() => {
    if (!currentCommunityId) {
      setCommunityMembers([]);
      return;
    }
    supabase
      .from("community_members")
      .select("user_id, display_name")
      .eq("community_id", currentCommunityId)
      .then(({ data, error }) => {
        if (!error) setCommunityMembers(data || []);
      });
  }, [currentCommunityId]);

  // --- auth actions ---
  const handleSignup = async () => {
    setAuthError(null);
    setAuthNotice(null);
    if (INVITE_CODE && inviteInput.trim() !== INVITE_CODE) {
      setAuthError("招待コードが正しくありません。");
      return;
    }
    if (!displayName.trim()) {
      setAuthError("名前を入力してください。");
      return;
    }
    setAuthBusy(true);
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { display_name: displayName.trim() } },
    });
    setAuthBusy(false);
    if (error) {
      setAuthError(error.message);
      return;
    }
    setAuthNotice("確認メールを送りました。メール内のリンクを開いてからログインしてください。");
  };

  const handleLogin = async () => {
    setAuthError(null);
    setAuthBusy(true);
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    setAuthBusy(false);
    if (error) setAuthError(error.message);
  };

  const handleLogout = async () => {
    await supabase.auth.signOut();
  };

  // Drops the recovery link's hash/query tokens from the address bar once
  // we're done trying to use them (either it worked, or we've given up on
  // it as expired) — not any earlier, since the implicit-flow client reads
  // those same tokens to establish the recovery session in the first place.
  const clearRecoveryUrlParams = () => {
    const url = new URL(window.location.href);
    url.hash = "";
    url.search = "";
    window.history.replaceState({}, "", url.toString());
  };

  const handleSendPasswordReset = async () => {
    setResetError(null);
    setResetNotice(null);
    setResetSending(true);
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
      redirectTo: window.location.origin,
    });
    setResetSending(false);
    if (error) {
      setResetError("しばらく時間をおいてからもう一度お試しください。");
      return;
    }
    // Same message whether or not the address is actually registered —
    // telling the difference would let someone probe for registered emails.
    setResetNotice(
      "登録されているメールアドレスなら、再設定用のメールを送りました。届かない場合は迷惑メールフォルダも確認してください。"
    );
    setResetCooldownUntil(Date.now() + 60000);
  };

  const handleUpdatePassword = async () => {
    setRecoveryError(null);
    if (newPassword.length < 6) {
      setRecoveryError("パスワードは6文字以上にしてください。");
      return;
    }
    if (newPassword !== newPasswordConfirm) {
      setRecoveryError("パスワードが一致しません。");
      return;
    }
    setRecoverySaving(true);
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    setRecoverySaving(false);
    if (error) {
      setRecoveryLinkExpired(true);
      return;
    }
    clearRecoveryUrlParams();
    setNewPassword("");
    setNewPasswordConfirm("");
    setRecoveryNotice("パスワードを変更しました。");
    setTimeout(() => {
      setAuthView("login");
      setRecoveryNotice(null);
    }, 1500);
  };

  const startEditName = () => {
    setNameDraft(myName);
    setNameError(null);
    setEditingName(true);
  };

  const cancelEditName = () => {
    setEditingName(false);
    setNameDraft("");
    setNameError(null);
  };

  const saveEditName = async () => {
    const trimmed = nameDraft.trim();
    if (!trimmed) return;
    setSavingName(true);
    setNameError(null);
    const { error: authError } = await supabase.auth.updateUser({ data: { display_name: trimmed } });
    if (authError) {
      setSavingName(false);
      setNameError(withDetail("名前の変更に失敗しました。", authError));
      return;
    }
    const { error: memberError } = await supabase
      .from("community_members")
      .update({ display_name: trimmed })
      .eq("user_id", session.user.id);
    if (memberError) {
      setSavingName(false);
      setNameError(withDetail("メンバー情報の更新に失敗しました。", memberError));
      return;
    }
    const { error: entriesError } = await supabase
      .from("diary_entries")
      .update({ author_name: trimmed })
      .eq("author_id", session.user.id);
    if (entriesError) {
      setSavingName(false);
      setNameError(withDetail("過去の投稿の更新に失敗しました。", entriesError));
      return;
    }
    const { error: commentsError } = await supabase
      .from("comments")
      .update({ author_name: trimmed })
      .eq("author_id", session.user.id);
    setSavingName(false);
    if (commentsError) {
      setNameError(withDetail("過去のコメントの更新に失敗しました。", commentsError));
      return;
    }
    setEntries((prev) =>
      prev.map((e) => ({
        ...(e.author_id === session.user.id ? { ...e, author_name: trimmed } : e),
        comments: e.comments.map((c) => (c.author_id === session.user.id ? { ...c, author_name: trimmed } : c)),
      }))
    );
    setDisplayNameOverride(trimmed);
    setEditingName(false);
  };

  // --- push notifications ---
  useEffect(() => {
    if (!session) return;
    supabase
      .from("push_subscriptions")
      .select("id")
      .eq("user_id", session.user.id)
      .limit(1)
      .then(({ data, error }) => {
        if (!error) setPushSubscribed((data || []).length > 0);
      });
  }, [session]);

  // Which push notification types the user wants. Fetched once on app
  // start (by the time the profile modal's own "section" is opened, this
  // has long since loaded); no row yet just means the defaults already
  // set in state above stand.
  useEffect(() => {
    if (!session) return;
    supabase
      .from("notification_prefs")
      .select("push_entry, push_comment, push_update, push_reaction")
      .eq("user_id", session.user.id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (!error && data) setNotificationPrefs(data);
      });
  }, [session]);

  // Each switch saves itself immediately; a failed upsert reverts the
  // optimistic flip and surfaces the error instead of silently losing it.
  const toggleNotificationPref = async (key) => {
    const prevPrefs = notificationPrefs;
    const nextPrefs = { ...prevPrefs, [key]: !prevPrefs[key] };
    setNotificationPrefs(nextPrefs);
    setNotificationPrefsError(null);
    const { error } = await supabase
      .from("notification_prefs")
      .upsert({ user_id: session.user.id, ...nextPrefs }, { onConflict: "user_id" });
    if (error) {
      setNotificationPrefs(prevPrefs);
      setNotificationPrefsError("保存できませんでした。");
    }
  };

  // Locks background scroll while the notification settings modal is open.
  // Its content (push status, 4 switches, reset link) can run a little
  // tall, and this is a plain overlay rather than one of the scroll-snap
  // modals, so there's nothing else keeping a stray drag from scrolling
  // the feed underneath it.
  useEffect(() => {
    if (!showNotificationSettingsModal) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [showNotificationSettingsModal]);

  // Shared by the initial opt-in and the reset flow below: registers the
  // service worker, requests permission, subscribes, and upserts the row.
  // Caller owns the busy flag; this only touches pushSubscribed/pushStatus.
  const subscribeToPush = async () => {
    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone;
    if (!isStandalone) {
      setPushStatus("ホーム画面に追加してから有効にできます。");
      return;
    }
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setPushStatus("この端末では利用できません。");
      return;
    }
    if (!VAPID_PUBLIC_KEY.trim()) {
      setPushStatus("通知の設定が未完了です(VAPID鍵が見つかりません)。");
      return;
    }
    try {
      const registration = await navigator.serviceWorker.register("/sw.js");
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setPushStatus("通知が許可されませんでした。");
        return;
      }
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
      const subJson = subscription.toJSON();
      const { error } = await supabase.from("push_subscriptions").upsert(
        {
          user_id: session.user.id,
          endpoint: subJson.endpoint,
          p256dh: subJson.keys.p256dh,
          auth_key: subJson.keys.auth,
        },
        { onConflict: "endpoint" }
      );
      if (error) {
        setPushStatus(withDetail("通知の登録に失敗しました。", error));
        return;
      }
      setPushSubscribed(true);
      setPushStatus("通知が有効になりました。");
    } catch (err) {
      setPushStatus(withDetail("通知の登録に失敗しました。", err));
    }
  };

  const handleEnablePush = async () => {
    setPushStatus(null);
    setPushBusy(true);
    await subscribeToPush();
    setPushBusy(false);
  };

  const handleResetPush = async () => {
    setPushStatus(null);
    setResettingPush(true);
    const { error: deleteError } = await supabase
      .from("push_subscriptions")
      .delete()
      .eq("user_id", session.user.id);
    if (deleteError) {
      setResettingPush(false);
      setPushStatus(withDetail("通知設定のリセットに失敗しました。", deleteError));
      return;
    }
    setPushSubscribed(false);
    await subscribeToPush();
    setResettingPush(false);
    setConfirmResetPush(false);
  };

  // --- draft autosave ---
  // New-entry draft: while the modal is open, persist title/content/date
  // 0.5s after the last keystroke; an all-empty draft is cleared instead
  // of written, so nothing lingers in localStorage forever.
  useEffect(() => {
    if (!showForm) return;
    const timer = setTimeout(() => {
      if (newTitle.trim() || newContent.trim()) {
        saveDraft(NEW_ENTRY_DRAFT_KEY, { title: newTitle, content: newContent, date: newDate });
      } else {
        clearDraft(NEW_ENTRY_DRAFT_KEY);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [showForm, newTitle, newContent, newDate]);

  // The textarea grows with each keystroke via its own onChange handler,
  // but a restored draft sets newContent programmatically on open — this
  // catches that case, running once the modal (and its now-filled
  // textarea) has actually mounted.
  useEffect(() => {
    if (showForm) autoGrowTextarea(newContentRef.current);
  }, [showForm]);

  // Same idea for the inline entry-edit textarea: it opens pre-filled with
  // the existing body, so it needs an initial resize too, not just on
  // every keystroke from here on.
  useEffect(() => {
    if (editingEntryId) autoGrowTextarea(editEntryTextareaRef.current);
  }, [editingEntryId]);

  // Comment drafts: restore any saved draft the first time an entry shows
  // up locally (won't clobber whatever the user is actively typing).
  useEffect(() => {
    setCommentDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      entries.forEach((e) => {
        if (next[e.id] === undefined) {
          const saved = loadDraft(`draft:comment:${e.id}`);
          if (saved && saved.trim()) {
            next[e.id] = saved;
            changed = true;
          }
        }
      });
      return changed ? next : prev;
    });
  }, [entries]);

  useEffect(() => {
    const timer = setTimeout(() => {
      Object.entries(commentDrafts).forEach(([entryId, text]) => {
        const key = `draft:comment:${entryId}`;
        if ((text || "").trim()) {
          saveDraft(key, text);
        } else {
          clearDraft(key);
        }
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [commentDrafts]);

  // --- entry / comment actions ---
  const handlePost = async () => {
    const trimmed = newContent.trim();
    if (!trimmed || !session || postCommunityIds.length === 0) return;
    setPosting(true);
    // No .select() here: the new row isn't linked into entry_communities
    // yet, so it wouldn't pass diary_entries' community-scoped SELECT
    // policy, and RETURNING a row that fails the SELECT policy raises "new
    // row violates row-level security policy". Generating the id
    // client-side avoids needing it back from the insert at all.
    const newEntryId = crypto.randomUUID();
    const { error } = await supabase.from("diary_entries").insert({
      id: newEntryId,
      author_id: session.user.id,
      author_name: myName,
      entry_date: newDate,
      title: newTitle.trim() || null,
      content: trimmed,
    });
    if (error) {
      setPosting(false);
      setErrorMsg(withDetail("投稿に失敗しました。", error));
      return;
    }
    const { error: linkError } = await supabase
      .from("entry_communities")
      .insert(postCommunityIds.map((communityId) => ({ entry_id: newEntryId, community_id: communityId })));
    if (linkError) {
      setPosting(false);
      setErrorMsg(withDetail("コミュニティへの投稿の紐付けに失敗しました。", linkError));
      return;
    }
    // Now that it's linked, the community-scoped SELECT policy allows
    // reading it back — fetch the server-confirmed row (real created_at
    // etc.) and drop it into the feed immediately, rather than waiting on
    // the realtime event this insert will also trigger. That realtime
    // handler dedupes on id, so this won't show up twice.
    const matchesCurrentFilter =
      postCommunityIds.includes(currentCommunityId) &&
      (!selectedAuthorId || session.user.id === selectedAuthorId) &&
      (!selectedDate || newDate === selectedDate);
    if (matchesCurrentFilter) {
      const { data: inserted } = await supabase.from("diary_entries").select("*").eq("id", newEntryId).single();
      if (inserted) {
        setEntries((prev) =>
          prev.some((e) => e.id === inserted.id) ? prev : [{ ...inserted, comments: [], reactions: [] }, ...prev]
        );
      }
    }
    setPosting(false);
    clearDraft(NEW_ENTRY_DRAFT_KEY);
    setNewTitle("");
    setNewContent("");
    setNewDate(todayStr());
    setShowForm(false);
  };

  const handleAddComment = async (entryId) => {
    const draft = (commentDrafts[entryId] || "").trim();
    if (!draft || !session || !currentCommunityId) return;
    setPostingComment((p) => ({ ...p, [entryId]: true }));
    const { data: inserted, error } = await supabase
      .from("comments")
      .insert({
        entry_id: entryId,
        author_id: session.user.id,
        author_name: myName,
        content: draft,
        community_id: currentCommunityId,
      })
      .select()
      .single();
    setPostingComment((p) => ({ ...p, [entryId]: false }));
    if (error) {
      setErrorMsg(withDetail("コメントの投稿に失敗しました。", error));
      return;
    }
    setCommentDrafts((d) => ({ ...d, [entryId]: "" }));
    clearDraft(`draft:comment:${entryId}`);
    if (inserted) {
      setEntries((prev) =>
        prev.map((e) =>
          e.id === entryId && !e.comments.some((c) => c.id === inserted.id)
            ? { ...e, comments: [...e.comments, inserted] }
            : e
        )
      );
    }
  };

  const startEditEntry = async (entry) => {
    setEditingEntryId(entry.id);
    setEditEntryTitleDraft(entry.title || "");
    setEditEntryDraft(entry.content);
    setEditEntryDateDraft(entry.entry_date);
    setEditEntryExtraCommunityIds([]);
    setConfirmAddCommunities(false);
    setEditEntryAvailableCommunities([]);
    // Candidates to add this entry to: communities the author is in that
    // it isn't already linked to (a single small query against the join
    // table — the current community is always among the linked ones
    // already, so it's excluded automatically here too).
    const { data, error } = await supabase.from("entry_communities").select("community_id").eq("entry_id", entry.id);
    if (error) return;
    const linkedIds = new Set((data || []).map((r) => r.community_id));
    setEditEntryAvailableCommunities(myCommunities.filter((c) => !linkedIds.has(c.id)));
  };

  const cancelEditEntry = () => {
    setEditingEntryId(null);
    setEditEntryTitleDraft("");
    setEditEntryDraft("");
    setEditEntryDateDraft("");
    setEditEntryExtraCommunityIds([]);
    setConfirmAddCommunities(false);
    setEditEntryAvailableCommunities([]);
  };

  const saveEditEntry = async (entryId) => {
    const trimmed = editEntryDraft.trim();
    if (!trimmed || !editEntryDateDraft) return;
    setSavingEntryEdit(true);

    const updatedFields = {
      title: editEntryTitleDraft.trim() || null,
      content: trimmed,
      entry_date: editEntryDateDraft,
    };
    const original = entries.find((e) => e.id === entryId);
    const hasContentChanges =
      !original ||
      original.title !== updatedFields.title ||
      original.content !== updatedFields.content ||
      original.entry_date !== updatedFields.entry_date;

    // The content update runs first, and only if there's one to run: doing
    // the community links first would also notify the newly-added
    // communities' members about a content update that hadn't happened yet.
    if (hasContentChanges) {
      const fieldsWithTimestamp = { ...updatedFields, updated_at: new Date().toISOString() };
      const { error } = await supabase.from("diary_entries").update(fieldsWithTimestamp).eq("id", entryId);
      if (error) {
        setSavingEntryEdit(false);
        setErrorMsg(withDetail("日記の更新に失敗しました。", error));
        return;
      }
      setEntries((prev) => prev.map((e) => (e.id === entryId ? { ...e, ...fieldsWithTimestamp } : e)));
    }

    if (editEntryExtraCommunityIds.length > 0) {
      const results = await Promise.all(
        editEntryExtraCommunityIds.map((communityId) =>
          supabase
            .from("entry_communities")
            .insert({ entry_id: entryId, community_id: communityId })
            .then(({ error: linkError }) => ({ communityId, error: linkError }))
        )
      );
      const nameOf = (communityId) => editEntryAvailableCommunities.find((c) => c.id === communityId)?.name;
      // A unique-violation means it's already linked — same end state as
      // a successful insert, so it counts as one.
      const succeededNames = results
        .filter((r) => !r.error || r.error.code === "23505")
        .map((r) => nameOf(r.communityId))
        .filter(Boolean);
      const failed = results.filter((r) => r.error && r.error.code !== "23505");
      if (succeededNames.length > 0) {
        setAddedCommunitiesNotice({
          entryId,
          text: `${succeededNames.map((n) => `『${n}』`).join("")}にも投稿しました`,
        });
        const noticeEntryId = entryId;
        setTimeout(
          () => setAddedCommunitiesNotice((cur) => (cur?.entryId === noticeEntryId ? null : cur)),
          4000
        );
      }
      if (failed.length > 0) {
        const failedNames = failed.map((r) => nameOf(r.communityId)).filter(Boolean).join("、");
        setErrorMsg(withDetail(`${failedNames}への追加に失敗しました。`, failed[0].error));
      }
    }

    setSavingEntryEdit(false);
    setEditingEntryId(null);
    setEditEntryTitleDraft("");
    setEditEntryDraft("");
    setEditEntryDateDraft("");
    setEditEntryExtraCommunityIds([]);
    setConfirmAddCommunities(false);
    setEditEntryAvailableCommunities([]);
  };

  const startEditComment = (comment) => {
    setEditingCommentId(comment.id);
    setEditCommentDraft(comment.content);
  };

  const cancelEditComment = () => {
    setEditingCommentId(null);
    setEditCommentDraft("");
  };

  const saveEditComment = async (commentId) => {
    const trimmed = editCommentDraft.trim();
    if (!trimmed) return;
    setSavingCommentEdit(true);
    const updatedFields = { content: trimmed, updated_at: new Date().toISOString() };
    const { error } = await supabase.from("comments").update(updatedFields).eq("id", commentId);
    setSavingCommentEdit(false);
    if (error) {
      setErrorMsg(withDetail("コメントの更新に失敗しました。", error));
      return;
    }
    setEntries((prev) =>
      prev.map((e) =>
        e.comments.some((c) => c.id === commentId)
          ? { ...e, comments: e.comments.map((c) => (c.id === commentId ? { ...c, ...updatedFields } : c)) }
          : e
      )
    );
    setEditingCommentId(null);
    setEditCommentDraft("");
  };

  const handleDeleteEntry = async (entryId) => {
    setDeletingEntry(true);
    const { error } = await supabase.from("diary_entries").delete().eq("id", entryId);
    setDeletingEntry(false);
    if (error) {
      setErrorMsg(withDetail("日記の削除に失敗しました。", error));
      return;
    }
    setEntries((prev) => prev.filter((e) => e.id !== entryId));
    setConfirmDeleteEntryId(null);
  };

  const handleDeleteComment = async (commentId) => {
    setDeletingComment(true);
    const { error } = await supabase.from("comments").delete().eq("id", commentId);
    setDeletingComment(false);
    if (error) {
      setErrorMsg(withDetail("コメントの削除に失敗しました。", error));
      return;
    }
    setEntries((prev) =>
      prev.map((e) =>
        e.comments.some((c) => c.id === commentId)
          ? { ...e, comments: e.comments.filter((c) => c.id !== commentId) }
          : e
      )
    );
    setConfirmDeleteCommentId(null);
  };

  // --- entry reactions ---
  // Optimistic add/remove: the local state flips immediately, then the
  // Supabase call confirms it. A unique-violation on insert (23505) just
  // means another tap/device already added the same reaction, which is the
  // state we were going for anyway, so it's treated as success.
  const toggleReaction = async (entry, emoji) => {
    if (!session || !currentCommunityId) return;
    const userId = session.user.id;
    const alreadyMine = (entry.reactions || []).some((r) => r.user_id === userId && r.emoji === emoji);
    if (alreadyMine) {
      setEntries((prev) =>
        prev.map((e) =>
          e.id === entry.id
            ? { ...e, reactions: e.reactions.filter((r) => !(r.user_id === userId && r.emoji === emoji)) }
            : e
        )
      );
      const { error } = await supabase
        .from("reactions")
        .delete()
        .eq("entry_id", entry.id)
        .eq("community_id", currentCommunityId)
        .eq("user_id", userId)
        .eq("emoji", emoji);
      if (error) {
        setEntries((prev) =>
          prev.map((e) =>
            e.id === entry.id
              ? {
                  ...e,
                  reactions: [
                    ...e.reactions,
                    { entry_id: entry.id, community_id: currentCommunityId, user_id: userId, emoji },
                  ],
                }
              : e
          )
        );
        setErrorMsg(withDetail("リアクションの取り消しに失敗しました。", error));
      }
    } else {
      setEntries((prev) =>
        prev.map((e) =>
          e.id === entry.id
            ? {
                ...e,
                reactions: [
                  ...(e.reactions || []),
                  { entry_id: entry.id, community_id: currentCommunityId, user_id: userId, emoji },
                ],
              }
            : e
        )
      );
      const { error } = await supabase
        .from("reactions")
        .insert({ entry_id: entry.id, community_id: currentCommunityId, user_id: userId, emoji });
      if (error && error.code !== "23505") {
        setEntries((prev) =>
          prev.map((e) =>
            e.id === entry.id
              ? { ...e, reactions: e.reactions.filter((r) => !(r.user_id === userId && r.emoji === emoji)) }
              : e
          )
        );
        setErrorMsg(withDetail("リアクションの追加に失敗しました。", error));
      }
    }
  };

  const openReactionPicker = (entryId) => {
    setReactionEmojiDraft("");
    setReactionCustomInputOpen(false);
    setReactionPickerEntryId(entryId);
  };

  const closeReactionPicker = () => {
    setReactionPickerEntryId(null);
    setReactionCustomInputOpen(false);
    setReactionEmojiDraft("");
  };

  const handleReactionEmojiInput = (entry, value) => {
    setReactionEmojiDraft(value);
    if (isSingleEmoji(value)) {
      toggleReaction(entry, value);
      closeReactionPicker();
    }
  };

  // Losing focus (tapping away, dismissing the keyboard) without a valid
  // emoji having been applied reverts just this slot back to its own +
  // button — the rest of the picker (the 5 quick emoji) stays open.
  const handleReactionEmojiInputBlur = () => {
    setReactionEmojiDraft("");
    setReactionCustomInputOpen(false);
  };

  // Close the whole picker on an outside tap. It's rendered inline rather
  // than in a backdrop-covered modal, so there's no backdrop click handler
  // to piggyback on — this is the equivalent for it.
  useEffect(() => {
    if (!reactionPickerEntryId) return;
    const handleOutside = (e) => {
      if (!e.target.closest?.(".konote-reaction-add-wrap")) closeReactionPicker();
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("touchstart", handleOutside);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("touchstart", handleOutside);
    };
  }, [reactionPickerEntryId]);

  // Always open the profile modal on its left ("record") page, showing the
  // current month in the calendar — not tied to the stats fetch below,
  // which can re-run for other reasons (e.g. communityMembers refreshing)
  // while the modal is already open and shouldn't yank the view back.
  useEffect(() => {
    if (!profileTarget) return;
    setProfilePage("record");
    const now = new Date();
    setCalendarMonth({ year: now.getFullYear(), month: now.getMonth() });
  }, [profileTarget]);

  // --- profile stats (via get_profile_stats RPC, called each time the modal opens) ---
  useEffect(() => {
    if (!profileTarget || !currentCommunityId) {
      setProfileStats({ count: 0 });
      return;
    }
    const targetId =
      profileTarget === myName
        ? session?.user?.id
        : communityMembers.find((m) => m.display_name === profileTarget)?.user_id;
    if (!targetId) {
      setProfileStats({ count: 0 });
      return;
    }
    let cancelled = false;
    setProfileStatsLoading(true);
    supabase
      .rpc("get_profile_stats", { p_community_id: currentCommunityId, p_target_user_id: targetId })
      .then(({ data, error }) => {
        if (cancelled) return;
        setProfileStatsLoading(false);
        const row = Array.isArray(data) ? data[0] : data;
        if (error || !row || !row.post_count) {
          setProfileStats({ count: 0 });
          return;
        }

        const uniqueDates = Array.from(new Set(row.entry_dates || [])).sort();

        let bestStreak = 1;
        let run = 1;
        for (let i = 1; i < uniqueDates.length; i++) {
          const prev = new Date(uniqueDates[i - 1] + "T00:00:00");
          const cur = new Date(uniqueDates[i] + "T00:00:00");
          const diffDays = Math.round((cur - prev) / 86400000);
          run = diffDays === 1 ? run + 1 : 1;
          if (run > bestStreak) bestStreak = run;
        }

        const dateSet = new Set(uniqueDates);
        const today = todayStr();
        const yesterday = dateStrFromDate(new Date(Date.now() - 86400000));
        let currentStreak = 0;
        let cursorDate = dateSet.has(today) ? today : dateSet.has(yesterday) ? yesterday : null;
        if (cursorDate) {
          let cursor = new Date(cursorDate + "T00:00:00");
          while (dateSet.has(dateStrFromDate(cursor))) {
            currentStreak += 1;
            cursor = new Date(cursor.getTime() - 86400000);
          }
        }

        setProfileStats({
          count: row.post_count,
          totalChars: row.total_chars,
          avgChars: Math.round(row.avg_chars),
          firstDate: row.first_date,
          lastDate: row.last_date,
          currentStreak,
          bestStreak,
          entryDates: uniqueDates,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [profileTarget, currentCommunityId, communityMembers, myName, session]);

  // --- grouping ---
  // Names of the current community's members (from community_members, not
  // just whoever has posted).
  const communityMemberNames = useMemo(
    () =>
      Array.from(new Set(communityMembers.map((m) => m.display_name).filter(Boolean))).sort((a, b) =>
        a.localeCompare(b, "ja")
      ),
    [communityMembers]
  );

  // user_id -> display_name, for rendering a reaction's per-person avatars.
  const memberNameById = useMemo(() => {
    const map = {};
    communityMembers.forEach((m) => {
      map[m.user_id] = m.display_name;
    });
    return map;
  }, [communityMembers]);

  // --- profile calendar (right page of the profile modal) ---
  const calendarWeeks = useMemo(
    () => buildCalendarWeeks(calendarMonth.year, calendarMonth.month),
    [calendarMonth]
  );
  const calendarEntryDateSet = useMemo(() => new Set(profileStats.entryDates || []), [profileStats.entryDates]);
  const calendarTodayKey = todayStr();
  const calendarBounds = useMemo(() => {
    const now = new Date();
    const currentMonthIndex = now.getFullYear() * 12 + now.getMonth();
    let minMonthIndex = currentMonthIndex;
    if (profileStats.firstDate) {
      const [fy, fm] = profileStats.firstDate.split("-").map(Number);
      minMonthIndex = fy * 12 + (fm - 1);
    }
    return { currentMonthIndex, minMonthIndex };
  }, [profileStats.firstDate]);
  const calendarMonthIndex = calendarMonth.year * 12 + calendarMonth.month;
  const canGoNextMonth = calendarMonthIndex < calendarBounds.currentMonthIndex;
  const canGoPrevMonth = calendarMonthIndex > calendarBounds.minMonthIndex;
  const goToCalendarMonth = (delta) => {
    setCalendarMonth((m) => {
      const d = new Date(m.year, m.month + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
  };

  // Tapping a day with a post filters by that date alone (clearing any
  // friend filter back to "すべて"), rather than one specific entry, so a
  // day with more than one post — from this person or, once the friend
  // filter is cleared, anyone else too — shows all of them.
  const goToCalendarDate = (dateKey) => {
    setProfileTarget(null);
    setSelectedAuthor(null);
    setSelectedDate(dateKey);
  };

  // Two-page (record / calendar) layout inside the profile modal: a
  // horizontally scroll-snapping pair of panes on narrow screens, side by
  // side on wide ones (see the >=640px rule in globals.css). The tab row
  // reflects and drives whichever page is in view.
  const recordPageRef = useRef(null);
  const calendarPageRef = useRef(null);
  const scrollToProfilePage = (page) => {
    const el = page === "record" ? recordPageRef.current : calendarPageRef.current;
    el?.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
  };
  const handleProfilePagesScroll = (e) => {
    const el = e.currentTarget;
    if (!el.clientWidth) return;
    setProfilePage(Math.round(el.scrollLeft / el.clientWidth) >= 1 ? "calendar" : "record");
  };

  // entries is already scoped to the current filters by the query itself
  // (see fetchEntriesPage above), so no client-side filtering here.
  const groups = {};
  entries.forEach((e) => {
    if (!groups[e.entry_date]) groups[e.entry_date] = [];
    groups[e.entry_date].push(e);
  });
  const sortedDates = Object.keys(groups).sort((a, b) => (a < b ? 1 : -1));
  Object.values(groups).forEach((list) =>
    list.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
  );

  // --- render: new-password screen from a password-recovery email link ---
  // Checked before the loading/signed-out branches below: a recovery link
  // signs the user in, so without this check they'd otherwise land
  // straight in the normal diary screen.
  if (authView === "recovery") {
    return (
      <div className="konote-app konote-onboarding">
        <div className="konote-cover">
          <div className="konote-ribbon" />
          <p className="konote-eyebrow">SHARED DIARY FOR FRIENDS</p>
          <h1 className="konote-title">こうかんノート</h1>
          <p className="konote-subtitle">新しいパスワードを設定</p>

          <div className="konote-auth-card">
            {recoveryLinkExpired ? (
              <>
                <p className="konote-error">リンクの有効期限が切れています。もう一度メールを送ってください。</p>
                <button
                  className="konote-join-btn"
                  onClick={() => {
                    clearRecoveryUrlParams();
                    setRecoveryLinkExpired(false);
                    setAuthView("forgot");
                  }}
                >
                  再設定メールの送信画面へ
                </button>
              </>
            ) : recoveryNotice ? (
              <p className="konote-error" style={{ color: "#2D6A93" }}>
                {recoveryNotice}
              </p>
            ) : (
              <>
                <label className="konote-field-label">新しいパスワード</label>
                <input
                  className="konote-auth-input"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="6文字以上"
                />
                <label className="konote-field-label">もう一度入力</label>
                <input
                  className="konote-auth-input"
                  type="password"
                  value={newPasswordConfirm}
                  onChange={(e) => setNewPasswordConfirm(e.target.value)}
                  placeholder="もう一度入力してください"
                />
                <button
                  className="konote-join-btn"
                  onClick={handleUpdatePassword}
                  disabled={recoverySaving || !newPassword || !newPasswordConfirm}
                >
                  {recoverySaving ? "保存中…" : "パスワードを変更する"}
                </button>
                {recoveryError && <p className="konote-error">{recoveryError}</p>}
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  // --- render: loading ---
  if (session === undefined) {
    return (
      <div className="konote-app konote-loading-screen">
        <p className="konote-loading-text">読み込み中…</p>
      </div>
    );
  }

  // --- render: password-reset request screen ---
  if (authView === "forgot") {
    return (
      <div className="konote-app konote-onboarding">
        <div className="konote-cover">
          <div className="konote-ribbon" />
          <p className="konote-eyebrow">SHARED DIARY FOR FRIENDS</p>
          <h1 className="konote-title">こうかんノート</h1>
          <p className="konote-subtitle">パスワードの再設定</p>

          <div className="konote-auth-card">
            <label className="konote-field-label">メールアドレス</label>
            <input
              className="konote-auth-input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
            <button
              className="konote-join-btn"
              onClick={handleSendPasswordReset}
              disabled={resetSending || !email.trim() || resetCooldownRemaining > 0}
            >
              {resetSending
                ? "送信中…"
                : resetCooldownRemaining > 0
                ? `再送まで${resetCooldownRemaining}秒`
                : "再設定メールを送る"}
            </button>
            {resetError && <p className="konote-error">{resetError}</p>}
            {resetNotice && (
              <p className="konote-error" style={{ color: "#2D6A93" }}>
                {resetNotice}
              </p>
            )}
            <button
              type="button"
              className="konote-text-link"
              onClick={() => {
                setAuthView("login");
                setResetError(null);
                setResetNotice(null);
              }}
            >
              ログインに戻る
            </button>
          </div>
        </div>
      </div>
    );
  }

  // --- render: signed out (login / signup) ---
  if (!session) {
    return (
      <div className="konote-app konote-onboarding">
        <div className="konote-cover">
          <div className="konote-ribbon" />
          <p className="konote-eyebrow">SHARED DIARY FOR FRIENDS</p>
          <h1 className="konote-title">こうかんノート</h1>
          <p className="konote-subtitle">友達と日記を回覧する、みんなの共有ノート。</p>

          <div className="konote-auth-toggle">
            <button
              className={mode === "login" ? "is-active" : ""}
              onClick={() => {
                setMode("login");
                setAuthError(null);
                setAuthNotice(null);
              }}
            >
              ログイン
            </button>
            <button
              className={mode === "signup" ? "is-active" : ""}
              onClick={() => {
                setMode("signup");
                setAuthError(null);
                setAuthNotice(null);
              }}
            >
              はじめて参加する
            </button>
          </div>

          <div className="konote-auth-card">
            {mode === "signup" && (
              <>
                {INVITE_CODE && (
                  <>
                    <label className="konote-field-label">招待コード</label>
                    <input
                      className="konote-auth-input"
                      value={inviteInput}
                      onChange={(e) => setInviteInput(e.target.value)}
                      placeholder="友達から聞いたコード"
                    />
                  </>
                )}
                <label className="konote-field-label">なまえ</label>
                <input
                  className="konote-auth-input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="ノートに表示する名前"
                  maxLength={20}
                />
              </>
            )}
            <label className="konote-field-label">メールアドレス</label>
            <input
              className="konote-auth-input"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
            <label className="konote-field-label">パスワード</label>
            <input
              className="konote-auth-input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="6文字以上"
            />
            <button
              className="konote-join-btn"
              onClick={mode === "signup" ? handleSignup : handleLogin}
              disabled={authBusy || !email.trim() || !password.trim()}
            >
              {authBusy ? "処理中…" : mode === "signup" ? "参加する" : "ログイン"}
            </button>
            {authError && <p className="konote-error">{authError}</p>}
            {authNotice && <p className="konote-error" style={{ color: "#2D6A93" }}>{authNotice}</p>}
            {mode === "login" && (
              <button
                type="button"
                className="konote-text-link"
                onClick={() => {
                  setAuthView("forgot");
                  setAuthError(null);
                  setAuthNotice(null);
                  setResetError(null);
                  setResetNotice(null);
                }}
              >
                パスワードを忘れた方はこちら
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // --- render: signed in, checking community membership ---
  if (communitiesLoading) {
    return (
      <div className="konote-app konote-loading-screen">
        <p className="konote-loading-text">読み込み中…</p>
      </div>
    );
  }

  // --- render: signed in, no community joined yet ---
  if (myCommunities.length === 0) {
    return (
      <div className="konote-app konote-onboarding">
        <div className="konote-cover">
          <div className="konote-ribbon" />
          <p className="konote-eyebrow">SHARED DIARY FOR FRIENDS</p>
          <h1 className="konote-title">こうかんノート</h1>
          <p className="konote-subtitle">コミュニティに参加または作成してください。</p>
          {errorMsg && <p className="konote-error">{errorMsg}</p>}
          <div className="konote-auth-card">
            <CommunityJoinCreateForm
              joinCode={joinCodeInput}
              onJoinCodeChange={setJoinCodeInput}
              onJoin={() => handleJoinByCode()}
              joining={joining}
              joinError={joinError}
              createName={createNameInput}
              onCreateNameChange={setCreateNameInput}
              onCreate={handleCreateCommunity}
              creating={creating}
              createError={createError}
              createdInfo={createdInfo}
              onCopy={handleCopyText}
            />
          </div>
        </div>
      </div>
    );
  }

  const currentCommunity = myCommunities.find((c) => c.id === currentCommunityId) || null;

  // --- render: signed in (diary feed) ---
  return (
    <div className="konote-app konote-app-feed">
      <header className="konote-header">
        <div className="konote-ribbon" />
        <button
          type="button"
          className="konote-header-bell-btn konote-bell-btn"
          onClick={handleOpenNotifications}
          aria-label="通知"
          title="通知"
        >
          🔔
          {unreadNotificationCount > 0 && <span className="konote-bell-badge" />}
        </button>
        <div className="konote-header-top">
          <div>
            <p className="konote-eyebrow">SHARED DIARY FOR FRIENDS</p>
            <h1 className="konote-title-sm">こうかんノート</h1>
          </div>
          <div className="konote-community-switcher">
            <select
              className="konote-community-select"
              value={currentCommunityId || ""}
              onChange={(e) => {
                setCurrentCommunityId(e.target.value);
                setSelectedAuthor(null);
              }}
              aria-label="コミュニティを切り替える"
            >
              {myCommunities.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="konote-community-add-btn"
              onClick={() => setShowMembersModal(true)}
              aria-label="メンバーを表示"
              title="メンバーを表示"
            >
              👥
            </button>
            <button
              type="button"
              className="konote-community-add-btn"
              onClick={() => {
                setJoinError(null);
                setCreateError(null);
                setShowCommunityModal(true);
              }}
              aria-label="コミュニティに参加または作成"
              title="コミュニティに参加または作成"
            >
              +
            </button>
          </div>
        </div>
        <div className="konote-me-row">
          <button
            type="button"
            className="konote-me-avatar konote-me-avatar-btn"
            style={{ background: colorForName(myName) }}
            onClick={() => setProfileTarget(myName)}
            aria-label="プロフィールを表示"
            title="プロフィールを表示"
          >
            {myName.charAt(0)}
          </button>
          <span className="konote-me-name">{myName} さんとして参加中</span>
        </div>
      </header>

      <main className="konote-page" ref={setPageEl}>
        {(pullDistance > 0 || isPullRefreshing) && (
          <div
            className="konote-pull-refresh"
            style={{ height: isPullRefreshing ? 40 : pullDistance }}
          >
            <span className={`konote-pull-refresh-spinner ${isPullRefreshing ? "is-spinning" : ""}`} />
          </div>
        )}
        {errorMsg && <div className="konote-error-banner">{errorMsg}</div>}

        {!entriesLoading && communityMemberNames.length > 0 && (
          <div className="konote-filter-wrap">
            <div className="konote-filter-row">
              {selectedDate ? (
                <div className="konote-date-filter-chip">
                  <button
                    type="button"
                    className="konote-date-filter-chip-body"
                    onClick={() => {
                      setDateFilterDraft(selectedDate);
                      setShowDateFilter((v) => !v);
                    }}
                    aria-label="日付を変更"
                    title="日付を変更"
                  >
                    📅 {formatDateStamp(selectedDate).main}
                  </button>
                  <button
                    type="button"
                    className="konote-date-filter-chip-close"
                    onClick={() => setSelectedDate(null)}
                    aria-label="日付の絞り込みを解除"
                    title="日付の絞り込みを解除"
                  >
                    ✕
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="konote-date-filter-btn"
                  onClick={() => {
                    setDateFilterDraft(todayStr());
                    setShowDateFilter((v) => !v);
                  }}
                  aria-label="日付で絞り込む"
                  title="日付で絞り込む"
                >
                  📅
                </button>
              )}
              <button
                className={`konote-filter-chip ${!selectedAuthor ? "is-active" : ""}`}
                onClick={() => setSelectedAuthor(null)}
              >
                すべて
              </button>
              {communityMemberNames.map((author) => (
                <button
                  key={author}
                  className={`konote-filter-chip ${selectedAuthor === author ? "is-active" : ""}`}
                  onClick={() => setSelectedAuthor(author)}
                >
                  <span className="konote-filter-avatar" style={{ background: colorForName(author) }}>
                    {author.charAt(0)}
                  </span>
                  {author}
                </button>
              ))}
            </div>
            {showDateFilter && (
              <div className="konote-date-filter-popover">
                <input
                  type="date"
                  className="konote-date-input"
                  value={dateFilterDraft}
                  onChange={(e) => setDateFilterDraft(e.target.value)}
                />
                <button
                  type="button"
                  className="konote-date-filter-apply"
                  onClick={() => {
                    setSelectedDate(dateFilterDraft);
                    setShowDateFilter(false);
                  }}
                  disabled={!dateFilterDraft}
                >
                  この日に絞り込む
                </button>
              </div>
            )}
          </div>
        )}

        {entriesLoading ? (
          <p className="konote-loading-text" style={{ color: "var(--muted-text)" }}>
            日記を読み込んでいます…
          </p>
        ) : sortedDates.length === 0 ? (
          <div className="konote-empty">
            {selectedDate ? (
              <p>この日の投稿はありません。</p>
            ) : selectedAuthor ? (
              <p>{selectedAuthor}さんの日記はまだありません。</p>
            ) : (
              <>
                <p>まだ日記がありません。</p>
                <p>今日あった出来事を書いてみましょう。</p>
              </>
            )}
          </div>
        ) : (
          sortedDates.map((date) => {
            const stamp = formatDateStamp(date);
            return (
              <section key={date} className={`konote-date-group ${isListMode ? "konote-date-group-flat" : ""}`}>
                {!isListMode && (
                  <div
                    className="konote-date-stamp"
                    style={{ transform: `rotate(${stampRotation(date)}deg)` }}
                  >
                    <span className="konote-stamp-date">{stamp.main}</span>
                    <span className="konote-stamp-weekday">({stamp.weekday})</span>
                  </div>
                )}
                {groups[date].map((entry) => {
                  const isExpanded = expandedEntryIds.has(entry.id);
                  const isRairaitei = typeof entry.content === "string" && entry.content.includes("来来亭");
                  return (
                  <Fragment key={entry.id}>
                    {isListMode && !isExpanded ? (
                      <button
                        type="button"
                        className="konote-list-row"
                        onClick={() => toggleExpandEntry(entry)}
                        disabled={expandingEntryId === entry.id}
                      >
                        <span className="konote-list-tab" style={{ background: colorForName(entry.author_name) }} />
                        <span className="konote-list-date">{formatDateStamp(entry.entry_date).main}</span>
                        <span className="konote-list-label">
                          {expandingEntryId === entry.id ? "読み込み中…" : listRowLabel(entry)}
                        </span>
                        <span
                          className="konote-avatar konote-list-avatar"
                          style={{ background: colorForName(entry.author_name) }}
                        >
                          {entry.author_name.charAt(0)}
                        </span>
                      </button>
                    ) : (
                  <article
                    className={`konote-entry ${highlightEntryId === entry.id ? "konote-entry-highlight" : ""}`}
                    id={`konote-entry-${entry.id}`}
                  >
                    <span className="konote-entry-tab" style={{ background: colorForName(entry.author_name) }} />
                    <div className="konote-entry-head">
                      <button
                        type="button"
                        className="konote-avatar konote-tap-avatar"
                        style={isRairaitei ? undefined : { background: colorForName(entry.author_name) }}
                        onClick={() => setProfileTarget(entry.author_name)}
                        aria-label={`${entry.author_name}さんのプロフィールを見る`}
                      >
                        {isRairaitei ? (
                          <img src="/icons/rairaitei.png" alt="" className="konote-rairaitei-avatar" />
                        ) : (
                          entry.author_name.charAt(0)
                        )}
                      </button>
                      <button
                        type="button"
                        className="konote-entry-author konote-tap-name"
                        onClick={() => setProfileTarget(entry.author_name)}
                      >
                        {entry.author_name}
                      </button>
                      {!entry.lite && entry.updated_at && entry.updated_at !== entry.created_at ? (
                        <div className="konote-entry-time-block">
                          <span className="konote-entry-time">
                            {formatTime(entry.entry_date, entry.created_at)}
                          </span>
                          <span className="konote-entry-time konote-time-edited">
                            編集 {formatCommentTime(entry.updated_at)}
                          </span>
                        </div>
                      ) : (
                        <span className="konote-entry-time">{formatTime(entry.entry_date, entry.created_at)}</span>
                      )}
                      {entry.author_id === session.user.id &&
                        editingEntryId !== entry.id &&
                        confirmDeleteEntryId !== entry.id && (
                          <>
                            <button
                              className="konote-edit-btn"
                              onClick={() => startEditEntry(entry)}
                              aria-label="日記を編集"
                              title="編集"
                            >
                              ✎
                            </button>
                            <button
                              className="konote-delete-btn"
                              onClick={() => setConfirmDeleteEntryId(entry.id)}
                              aria-label="日記を削除"
                              title="削除"
                            >
                              🗑
                            </button>
                          </>
                        )}
                      {isListMode && (
                        <button
                          type="button"
                          className="konote-collapse-btn"
                          onClick={() => toggleExpandEntry(entry)}
                          aria-label="折りたたむ"
                          title="折りたたむ"
                        >
                          ▲
                        </button>
                      )}
                    </div>
                    {confirmDeleteEntryId === entry.id ? (
                      <div className="konote-delete-confirm">
                        <p className="konote-delete-confirm-text">本当に削除しますか？</p>
                        <div className="konote-edit-actions">
                          <button
                            className="konote-edit-cancel"
                            onClick={() => setConfirmDeleteEntryId(null)}
                            disabled={deletingEntry}
                          >
                            キャンセル
                          </button>
                          <button
                            className="konote-delete-confirm-btn"
                            onClick={() => handleDeleteEntry(entry.id)}
                            disabled={deletingEntry}
                          >
                            {deletingEntry ? "削除中…" : "削除"}
                          </button>
                        </div>
                      </div>
                    ) : editingEntryId === entry.id ? (
                      <div className="konote-edit-block">
                        <input
                          type="text"
                          className="konote-edit-title-input"
                          value={editEntryTitleDraft}
                          onChange={(e) => setEditEntryTitleDraft(e.target.value)}
                          placeholder="タイトル(任意)"
                          maxLength={60}
                          disabled={confirmAddCommunities}
                        />
                        <textarea
                          ref={editEntryTextareaRef}
                          className="konote-edit-textarea konote-entry-edit-textarea"
                          value={editEntryDraft}
                          onChange={(e) => {
                            setEditEntryDraft(e.target.value);
                            autoGrowTextarea(e.target);
                          }}
                          onFocus={handleEntryTextareaFocus}
                          rows={8}
                          disabled={confirmAddCommunities}
                        />
                        <input
                          type="date"
                          className="konote-date-input konote-edit-date-input"
                          value={editEntryDateDraft}
                          onChange={(e) => setEditEntryDateDraft(e.target.value)}
                          disabled={confirmAddCommunities}
                        />
                        {editEntryAvailableCommunities.length > 0 && (
                          <>
                            <label className="konote-field-label">他のコミュニティにも投稿</label>
                            <div className="konote-community-checkbox-list">
                              {editEntryAvailableCommunities.map((c) => (
                                <label key={c.id} className="konote-community-checkbox">
                                  <input
                                    type="checkbox"
                                    checked={editEntryExtraCommunityIds.includes(c.id)}
                                    disabled={confirmAddCommunities}
                                    onChange={(e) => {
                                      setEditEntryExtraCommunityIds((prev) =>
                                        e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id)
                                      );
                                    }}
                                  />
                                  {c.name}
                                </label>
                              ))}
                            </div>
                          </>
                        )}
                        {confirmAddCommunities ? (
                          <div className="konote-delete-confirm">
                            <p className="konote-delete-confirm-text">
                              {editEntryExtraCommunityIds
                                .map((id) => editEntryAvailableCommunities.find((c) => c.id === id)?.name)
                                .filter(Boolean)
                                .map((n) => `『${n}』`)
                                .join("")}
                              のメンバーにも、この日記が見えるようになります。コメントは引き継がれません。この追加は、あとから取り消せません。
                            </p>
                            <div className="konote-edit-actions">
                              <button
                                className="konote-edit-cancel"
                                onClick={() => setConfirmAddCommunities(false)}
                                disabled={savingEntryEdit}
                              >
                                戻る
                              </button>
                              <button
                                className="konote-delete-confirm-btn"
                                onClick={() => saveEditEntry(entry.id)}
                                disabled={savingEntryEdit}
                              >
                                {savingEntryEdit ? "保存中…" : "追加して保存"}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="konote-edit-actions">
                            <button
                              className="konote-edit-cancel"
                              onClick={cancelEditEntry}
                              disabled={savingEntryEdit}
                            >
                              キャンセル
                            </button>
                            <button
                              className="konote-edit-save"
                              onClick={() => {
                                if (editEntryExtraCommunityIds.length > 0) {
                                  setConfirmAddCommunities(true);
                                } else {
                                  saveEditEntry(entry.id);
                                }
                              }}
                              disabled={!editEntryDraft.trim() || !editEntryDateDraft || savingEntryEdit}
                            >
                              {savingEntryEdit ? "保存中…" : "保存"}
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        {entry.title && <h3 className="konote-entry-title">{entry.title}</h3>}
                        <p className="konote-entry-content">{entry.content}</p>
                        {addedCommunitiesNotice?.entryId === entry.id && (
                          <p className="konote-error" style={{ color: "var(--kon-peki)" }}>
                            {addedCommunitiesNotice.text}
                          </p>
                        )}
                      </>
                    )}

                    <div className="konote-reactions">
                      {groupReactions(entry.reactions, session.user.id).map(({ emoji, mine, userIds }) => (
                        <button
                          key={emoji}
                          type="button"
                          className={`konote-reaction-chip ${mine ? "is-mine" : ""}`}
                          onClick={() => toggleReaction(entry, emoji)}
                        >
                          <span>{emoji}</span>
                          <span className="konote-reaction-avatars">
                            {userIds.map((uid) => {
                              const name = memberNameById[uid] || "?";
                              return (
                                <span
                                  key={uid}
                                  className="konote-reaction-avatar"
                                  style={{ background: colorForName(name) }}
                                >
                                  {name.charAt(0)}
                                </span>
                              );
                            })}
                          </span>
                        </button>
                      ))}
                      <div className="konote-reaction-add-wrap">
                        <button
                          type="button"
                          className="konote-reaction-add-btn"
                          onClick={() => openReactionPicker(entry.id)}
                          aria-label="リアクションを追加"
                          title="リアクションを追加"
                        >
                          ＋
                        </button>
                        {reactionPickerEntryId === entry.id && (
                          <div className="konote-reaction-picker">
                            {(recentReactionEmojis.length > 0 ? recentReactionEmojis : DEFAULT_REACTION_EMOJIS).map(
                              (emoji) => (
                                <button
                                  key={emoji}
                                  type="button"
                                  className="konote-reaction-picker-btn"
                                  onClick={() => {
                                    toggleReaction(entry, emoji);
                                    closeReactionPicker();
                                  }}
                                >
                                  {emoji}
                                </button>
                              )
                            )}
                            {reactionCustomInputOpen ? (
                              <input
                                type="text"
                                className="konote-reaction-emoji-input"
                                value={reactionEmojiDraft}
                                autoFocus
                                onChange={(e) => handleReactionEmojiInput(entry, e.target.value)}
                                onBlur={handleReactionEmojiInputBlur}
                                maxLength={8}
                              />
                            ) : (
                              <button
                                type="button"
                                className="konote-reaction-picker-btn konote-reaction-picker-custom-btn"
                                onClick={() => setReactionCustomInputOpen(true)}
                                aria-label="絵文字を入力"
                                title="絵文字を入力"
                              >
                                ＋
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="konote-comments">
                      {(entry.comments || []).map((c) => (
                        <div className="konote-comment" key={c.id}>
                          <button
                            type="button"
                            className="konote-comment-avatar konote-tap-avatar"
                            style={{ background: colorForName(c.author_name) }}
                            onClick={() => setProfileTarget(c.author_name)}
                            aria-label={`${c.author_name}さんのプロフィールを見る`}
                          >
                            {c.author_name.charAt(0)}
                          </button>
                          <div className="konote-comment-body">
                            <div className="konote-comment-meta-row">
                              <button
                                type="button"
                                className="konote-comment-author konote-tap-name"
                                onClick={() => setProfileTarget(c.author_name)}
                              >
                                {c.author_name}
                              </button>
                              {c.updated_at !== c.created_at ? (
                                <div className="konote-comment-time-block">
                                  <span className="konote-comment-time">{formatCommentTime(c.created_at)}</span>
                                  <span className="konote-comment-time konote-time-edited">
                                    編集 {formatCommentTime(c.updated_at)}
                                  </span>
                                </div>
                              ) : (
                                <span className="konote-comment-time">{formatCommentTime(c.created_at)}</span>
                              )}
                            </div>
                            {confirmDeleteCommentId === c.id ? (
                              <div className="konote-delete-confirm konote-delete-confirm-sm">
                                <p className="konote-delete-confirm-text">本当に削除しますか？</p>
                                <div className="konote-edit-actions">
                                  <button
                                    className="konote-edit-cancel"
                                    onClick={() => setConfirmDeleteCommentId(null)}
                                    disabled={deletingComment}
                                  >
                                    キャンセル
                                  </button>
                                  <button
                                    className="konote-delete-confirm-btn"
                                    onClick={() => handleDeleteComment(c.id)}
                                    disabled={deletingComment}
                                  >
                                    {deletingComment ? "削除中…" : "削除"}
                                  </button>
                                </div>
                              </div>
                            ) : editingCommentId === c.id ? (
                              <div className="konote-edit-block konote-edit-block-sm">
                                <textarea
                                  className="konote-edit-textarea"
                                  value={editCommentDraft}
                                  onChange={(e) => setEditCommentDraft(e.target.value)}
                                  rows={2}
                                  maxLength={200}
                                />
                                <div className="konote-edit-actions">
                                  <button
                                    className="konote-edit-cancel"
                                    onClick={cancelEditComment}
                                    disabled={savingCommentEdit}
                                  >
                                    キャンセル
                                  </button>
                                  <button
                                    className="konote-edit-save"
                                    onClick={() => saveEditComment(c.id)}
                                    disabled={!editCommentDraft.trim() || savingCommentEdit}
                                  >
                                    {savingCommentEdit ? "保存中…" : "保存"}
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <span className="konote-comment-text">{c.content}</span>
                            )}
                          </div>
                          {c.author_id === session.user.id &&
                            editingCommentId !== c.id &&
                            confirmDeleteCommentId !== c.id && (
                              <>
                                <button
                                  className="konote-edit-btn konote-edit-btn-sm"
                                  onClick={() => startEditComment(c)}
                                  aria-label="コメントを編集"
                                  title="編集"
                                >
                                  ✎
                                </button>
                                <button
                                  className="konote-delete-btn konote-delete-btn-sm"
                                  onClick={() => setConfirmDeleteCommentId(c.id)}
                                  aria-label="コメントを削除"
                                  title="削除"
                                >
                                  🗑
                                </button>
                              </>
                            )}
                        </div>
                      ))}
                      <div className="konote-comment-form">
                        <input
                          className="konote-comment-input"
                          placeholder="ひとこと残す…"
                          value={commentDrafts[entry.id] || ""}
                          onChange={(e) => setCommentDrafts((d) => ({ ...d, [entry.id]: e.target.value }))}
                          onKeyDown={(e) => e.key === "Enter" && handleAddComment(entry.id)}
                          maxLength={200}
                        />
                        <button
                          className="konote-comment-send"
                          onClick={() => handleAddComment(entry.id)}
                          disabled={!(commentDrafts[entry.id] || "").trim() || postingComment[entry.id]}
                          aria-label="コメントを送る"
                        >
                          ➤
                        </button>
                      </div>
                    </div>
                  </article>
                    )}
                  </Fragment>
                  );
                })}
              </section>
            );
          })
        )}

        {!entriesLoading && entries.length > 0 && (
          <div ref={sentinelRef} className="konote-load-sentinel">
            {loadingMore ? (
              <p className="konote-loading-text" style={{ color: "var(--muted-text)" }}>
                読み込み中…
              </p>
            ) : !hasMore ? (
              <p className="konote-no-more-text">これ以上の投稿はありません</p>
            ) : null}
          </div>
        )}
      </main>

      {showScrollTop && (
        <button
          type="button"
          className="konote-scroll-top-btn"
          onClick={scrollToTop}
          aria-label="ページの一番上に戻る"
          title="ページの一番上に戻る"
        >
          ↑
        </button>
      )}

      <button
        className="konote-fab"
        onClick={() => {
          const draft = loadDraft(NEW_ENTRY_DRAFT_KEY);
          setNewTitle(draft?.title || "");
          setNewContent(draft?.content || "");
          setNewDate(draft?.date || todayStr());
          setShowForm(true);
          setPostCommunityIds(currentCommunityId ? [currentCommunityId] : []);
        }}
        aria-label="日記を書く"
      >
        ＋
      </button>

      {showForm && (
        <div className="konote-modal-backdrop" onClick={() => !posting && setShowForm(false)}>
          <div className="konote-modal konote-entry-form-modal" onClick={(e) => e.stopPropagation()}>
            <div className="konote-modal-head">
              <h2>今日の一言</h2>
              <button className="konote-modal-close" onClick={() => setShowForm(false)} aria-label="閉じる">
                ✕
              </button>
            </div>
            <label className="konote-field-label">日付</label>
            <input
              type="date"
              className="konote-date-input"
              value={newDate}
              onChange={(e) => setNewDate(e.target.value)}
            />
            <label className="konote-field-label">タイトル(任意)</label>
            <input
              type="text"
              className="konote-auth-input"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="タイトル(任意)"
              maxLength={60}
            />
            <label className="konote-field-label">今日の出来事</label>
            <textarea
              ref={newContentRef}
              className="konote-textarea"
              value={newContent}
              onChange={(e) => {
                setNewContent(e.target.value);
                autoGrowTextarea(e.target);
              }}
              placeholder="今日はどんな一日だった？"
              onFocus={handleEntryTextareaFocus}
              rows={8}
            />
            <label className="konote-field-label">投稿先コミュニティ</label>
            <div className="konote-community-checkbox-list">
              {myCommunities.map((c) => (
                <label key={c.id} className="konote-community-checkbox">
                  <input
                    type="checkbox"
                    checked={postCommunityIds.includes(c.id)}
                    onChange={(e) => {
                      setPostCommunityIds((prev) =>
                        e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id)
                      );
                    }}
                  />
                  {c.name}
                </label>
              ))}
            </div>
            <button
              className="konote-submit-btn"
              onClick={handlePost}
              disabled={!newContent.trim() || posting || postCommunityIds.length === 0}
            >
              {posting ? "投稿中…" : "ノートに書く"}
            </button>
          </div>
        </div>
      )}

      {profileTarget && (
        <div className="konote-modal-backdrop" onClick={() => setProfileTarget(null)}>
          <div className="konote-modal konote-profile-modal" onClick={(e) => e.stopPropagation()}>
            <div className="konote-modal-head">
              <h2>プロフィール</h2>
              <button className="konote-modal-close" onClick={() => setProfileTarget(null)} aria-label="閉じる">
                ✕
              </button>
            </div>

            <div className="konote-profile-tabs">
              <button
                type="button"
                className={`konote-profile-tab ${profilePage === "record" ? "is-active" : ""}`}
                onClick={() => scrollToProfilePage("record")}
              >
                記録
              </button>
              <button
                type="button"
                className={`konote-profile-tab ${profilePage === "calendar" ? "is-active" : ""}`}
                onClick={() => scrollToProfilePage("calendar")}
              >
                カレンダー
              </button>
            </div>

            <div className="konote-profile-pages" onScroll={handleProfilePagesScroll}>
            <div className="konote-profile-page" ref={recordPageRef}>
            <div className="konote-profile-head">
              <span className="konote-avatar konote-profile-avatar" style={{ background: colorForName(profileTarget) }}>
                {profileTarget.charAt(0)}
              </span>
              {profileTarget === myName && editingName ? (
                <div className="konote-profile-name-edit">
                  <input
                    type="text"
                    className="konote-auth-input"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    placeholder="なまえ"
                    maxLength={20}
                  />
                  <div className="konote-edit-actions">
                    <button className="konote-edit-cancel" onClick={cancelEditName} disabled={savingName}>
                      キャンセル
                    </button>
                    <button
                      className="konote-edit-save"
                      onClick={saveEditName}
                      disabled={!nameDraft.trim() || savingName}
                    >
                      {savingName ? "保存中…" : "保存"}
                    </button>
                  </div>
                  {nameError && <p className="konote-error">{nameError}</p>}
                </div>
              ) : (
                <>
                  <span className="konote-profile-name">{profileTarget}</span>
                  {profileTarget === myName && (
                    <button
                      type="button"
                      className="konote-edit-btn"
                      onClick={startEditName}
                      aria-label="名前を変更"
                      title="名前を変更"
                    >
                      ✎
                    </button>
                  )}
                </>
              )}
            </div>

            {profileStatsLoading ? (
              <p className="konote-loading-text" style={{ color: "var(--muted-text)" }}>
                読み込み中…
              </p>
            ) : profileStats.count === 0 ? (
              <p className="konote-profile-empty">まだ投稿がありません。</p>
            ) : (
              <div className="konote-profile-stats">
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">投稿数</span>
                  <span className="konote-profile-stat-value">
                    {profileStats.count}
                    <span className="konote-profile-stat-unit">件</span>
                  </span>
                </div>
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">合計文字数</span>
                  <span className="konote-profile-stat-value">
                    {profileStats.totalChars}
                    <span className="konote-profile-stat-unit">文字</span>
                  </span>
                </div>
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">平均文字数</span>
                  <span className="konote-profile-stat-value">
                    {profileStats.avgChars}
                    <span className="konote-profile-stat-unit">文字</span>
                  </span>
                </div>
                <div aria-hidden="true" />
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">連続投稿(現在)</span>
                  <span className="konote-profile-stat-value">
                    {profileStats.currentStreak}
                    <span className="konote-profile-stat-unit">日</span>
                  </span>
                </div>
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">連続投稿(自己ベスト)</span>
                  <span className="konote-profile-stat-value">
                    {profileStats.bestStreak}
                    <span className="konote-profile-stat-unit">日</span>
                  </span>
                </div>
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">初投稿日</span>
                  <span className="konote-profile-stat-value">
                    {formatDateStampWithYear(profileStats.firstDate).main}
                    ({formatDateStampWithYear(profileStats.firstDate).weekday})
                  </span>
                </div>
                <div className="konote-profile-stat">
                  <span className="konote-profile-stat-label">最終投稿日</span>
                  <span className="konote-profile-stat-value">
                    {formatDateStampWithYear(profileStats.lastDate).main}
                    ({formatDateStampWithYear(profileStats.lastDate).weekday})
                  </span>
                </div>
              </div>
            )}

            {profileTarget === myName && (
              <>
                <button
                  type="button"
                  className="konote-profile-notify-btn"
                  onClick={() => setShowNotificationSettingsModal(true)}
                >
                  通知設定
                </button>
                <button className="konote-profile-logout" onClick={handleLogout}>
                  ログアウト
                </button>
              </>
            )}
            </div>

            <div className="konote-profile-page" ref={calendarPageRef}>
              <div className="konote-calendar">
                <div className="konote-calendar-head">
                  <button
                    type="button"
                    className="konote-calendar-nav-btn"
                    onClick={() => goToCalendarMonth(-1)}
                    disabled={!canGoPrevMonth}
                    aria-label="前の月"
                  >
                    ◀
                  </button>
                  <span className="konote-calendar-title">
                    {calendarMonth.year}年{calendarMonth.month + 1}月
                  </span>
                  <button
                    type="button"
                    className="konote-calendar-nav-btn"
                    onClick={() => goToCalendarMonth(1)}
                    disabled={!canGoNextMonth}
                    aria-label="次の月"
                  >
                    ▶
                  </button>
                </div>
                <div className="konote-calendar-weekdays">
                  {WEEKDAY_KANJI.map((wd) => (
                    <span key={wd}>{wd}</span>
                  ))}
                </div>
                <div className="konote-calendar-grid">
                  {calendarWeeks.map((week, wi) => (
                    <div className="konote-calendar-row" key={wi}>
                      {week.map((cell, ci) => {
                        const hasEntry = cell && calendarEntryDateSet.has(cell.key);
                        const cellClassName = `konote-calendar-cell ${
                          cell && cell.key === calendarTodayKey ? "is-today" : ""
                        }`;
                        const cellContent = cell && (
                          <>
                            <span className="konote-calendar-day">{cell.day}</span>
                            {hasEntry && (
                              <span className="konote-calendar-dot" style={{ background: colorForName(profileTarget) }} />
                            )}
                          </>
                        );
                        return hasEntry ? (
                          <button
                            key={cell.key}
                            type="button"
                            className={cellClassName}
                            onClick={() => goToCalendarDate(cell.key)}
                            aria-label={`${cell.day}日の日記を見る`}
                          >
                            {cellContent}
                          </button>
                        ) : (
                          <div key={cell ? cell.key : `blank-${ci}`} className={cellClassName}>
                            {cellContent}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
            </div>
          </div>
        </div>
      )}

      {showNotificationSettingsModal && (
        <div
          className="konote-modal-backdrop"
          onClick={() => {
            setShowNotificationSettingsModal(false);
            setConfirmResetPush(false);
          }}
        >
          <div className="konote-modal konote-notification-settings-modal" onClick={(e) => e.stopPropagation()}>
            <div className="konote-modal-head">
              <h2>通知設定</h2>
              <button
                className="konote-modal-close"
                onClick={() => {
                  setShowNotificationSettingsModal(false);
                  setConfirmResetPush(false);
                }}
                aria-label="閉じる"
              >
                ✕
              </button>
            </div>

            {pushSubscribed ? (
              <p className="konote-notification-push-status">プッシュ通知: オン</p>
            ) : (
              <>
                <p className="konote-notification-push-status is-off">プッシュ通知: オフ</p>
                <button
                  type="button"
                  className="konote-profile-notify-btn"
                  onClick={handleEnablePush}
                  disabled={pushBusy}
                >
                  {pushBusy ? "処理中…" : "通知を受け取る"}
                </button>
              </>
            )}
            {pushStatus && (
              <p className="konote-error" style={pushSubscribed ? { color: "#2D6A93" } : undefined}>
                {pushStatus}
              </p>
            )}

            <div className="konote-notification-prefs">
              <p className="konote-field-label">プッシュ通知の種類</p>
              {!pushSubscribed && (
                <p className="konote-notification-prefs-hint">
                  プッシュ通知がオフです。上の「通知を受け取る」から有効にしてください。
                </p>
              )}
              <label className={`konote-notification-pref-row ${!pushSubscribed ? "is-disabled" : ""}`}>
                <div className="konote-notification-pref-text">
                  <span className="konote-notification-pref-label">投稿(新しい日記)</span>
                  <span className="konote-notification-pref-desc">
                    コミュニティに新しい日記が投稿された時
                  </span>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  checked={notificationPrefs.push_entry}
                  disabled={!pushSubscribed}
                  onChange={() => toggleNotificationPref("push_entry")}
                />
              </label>
              <label className={`konote-notification-pref-row ${!pushSubscribed ? "is-disabled" : ""}`}>
                <div className="konote-notification-pref-text">
                  <span className="konote-notification-pref-label">更新(日記の編集)</span>
                  <span className="konote-notification-pref-desc">日記が編集された時</span>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  checked={notificationPrefs.push_update}
                  disabled={!pushSubscribed}
                  onChange={() => toggleNotificationPref("push_update")}
                />
              </label>
              <label className={`konote-notification-pref-row ${!pushSubscribed ? "is-disabled" : ""}`}>
                <div className="konote-notification-pref-text">
                  <span className="konote-notification-pref-label">コメント</span>
                  <span className="konote-notification-pref-desc">日記にコメントが付いた時</span>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  checked={notificationPrefs.push_comment}
                  disabled={!pushSubscribed}
                  onChange={() => toggleNotificationPref("push_comment")}
                />
              </label>
              <label className={`konote-notification-pref-row ${!pushSubscribed ? "is-disabled" : ""}`}>
                <div className="konote-notification-pref-text">
                  <span className="konote-notification-pref-label">リアクション</span>
                  <span className="konote-notification-pref-desc">自分の日記へのリアクション</span>
                </div>
                <input
                  type="checkbox"
                  role="switch"
                  checked={notificationPrefs.push_reaction}
                  disabled={!pushSubscribed}
                  onChange={() => toggleNotificationPref("push_reaction")}
                />
              </label>
              {notificationPrefsError && <p className="konote-error">{notificationPrefsError}</p>}
            </div>

            <p className="konote-notification-prefs-note">
              通知欄にはすべての通知が届きます。ここではプッシュ通知にするものだけを選べます。
            </p>

            {confirmResetPush ? (
              <div className="konote-delete-confirm">
                <p className="konote-delete-confirm-text">通知の登録をやり直します。よろしいですか？</p>
                <div className="konote-edit-actions">
                  <button
                    className="konote-edit-cancel"
                    onClick={() => setConfirmResetPush(false)}
                    disabled={resettingPush}
                  >
                    キャンセル
                  </button>
                  <button className="konote-delete-confirm-btn" onClick={handleResetPush} disabled={resettingPush}>
                    {resettingPush ? "リセット中…" : "リセット"}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="konote-text-link konote-notification-reset-link"
                onClick={() => setConfirmResetPush(true)}
              >
                通知設定をリセットする
              </button>
            )}
          </div>
        </div>
      )}

      {showCommunityModal && (
        <div className="konote-modal-backdrop" onClick={() => setShowCommunityModal(false)}>
          <div className="konote-modal" onClick={(e) => e.stopPropagation()}>
            <div className="konote-modal-head">
              <h2>コミュニティに参加/作成</h2>
              <button
                className="konote-modal-close"
                onClick={() => setShowCommunityModal(false)}
                aria-label="閉じる"
              >
                ✕
              </button>
            </div>
            <CommunityJoinCreateForm
              joinCode={joinCodeInput}
              onJoinCodeChange={setJoinCodeInput}
              onJoin={() => handleJoinByCode()}
              joining={joining}
              joinError={joinError}
              createName={createNameInput}
              onCreateNameChange={setCreateNameInput}
              onCreate={handleCreateCommunity}
              creating={creating}
              createError={createError}
              createdInfo={createdInfo}
              onCopy={handleCopyText}
            />
          </div>
        </div>
      )}

      {showNotificationsModal && (
        <div className="konote-modal-backdrop" onClick={() => setShowNotificationsModal(false)}>
          <div className="konote-modal" onClick={(e) => e.stopPropagation()}>
            <div className="konote-modal-head">
              <h2>通知</h2>
              <button
                className="konote-modal-close"
                onClick={() => setShowNotificationsModal(false)}
                aria-label="閉じる"
              >
                ✕
              </button>
            </div>

            {notificationsLoading ? (
              <p className="konote-loading-text" style={{ color: "var(--muted-text)" }}>
                読み込み中…
              </p>
            ) : notifications.length === 0 ? (
              <div className="konote-empty">
                <p>まだ通知はありません。</p>
              </div>
            ) : (
              <div className="konote-notification-list">
                {notifications.map((n) => (
                  <button
                    type="button"
                    key={n.id}
                    className="konote-notification-row"
                    onClick={() => handleNotificationClick(n)}
                  >
                    <span
                      className="konote-avatar"
                      style={{ background: colorForName(n.actor_name) }}
                    >
                      {(n.actor_name || "?").charAt(0)}
                    </span>
                    <div className="konote-notification-text">
                      <p className="konote-notification-title">{n.title}</p>
                      {n.body && <p className="konote-notification-body">{n.body}</p>}
                    </div>
                    <span className="konote-notification-time">{formatRelativeTime(n.created_at)}</span>
                  </button>
                ))}
                <div ref={notificationSentinelRef} className="konote-load-sentinel">
                  {notificationsLoadingMore ? (
                    <p className="konote-loading-text" style={{ color: "var(--muted-text)" }}>
                      読み込み中…
                    </p>
                  ) : !hasMoreNotifications ? (
                    <p className="konote-no-more-text">これ以上の通知はありません</p>
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {showMembersModal &&
        currentCommunity &&
        (() => {
          const inviteLink = `${window.location.origin}${window.location.pathname}?invite=${currentCommunity.invite_code}`;
          return (
            <div className="konote-modal-backdrop" onClick={() => setShowMembersModal(false)}>
              <div className="konote-modal" onClick={(e) => e.stopPropagation()}>
                <div className="konote-modal-head">
                  {editingCommunityName ? (
                    <div className="konote-profile-name-edit">
                      <input
                        type="text"
                        className="konote-auth-input"
                        value={communityNameDraft}
                        onChange={(e) => setCommunityNameDraft(e.target.value)}
                        placeholder="コミュニティ名"
                        maxLength={20}
                      />
                      <div className="konote-edit-actions">
                        <button
                          className="konote-edit-cancel"
                          onClick={cancelEditCommunityName}
                          disabled={savingCommunityName}
                        >
                          キャンセル
                        </button>
                        <button
                          className="konote-edit-save"
                          onClick={saveEditCommunityName}
                          disabled={!communityNameDraft.trim() || savingCommunityName}
                        >
                          {savingCommunityName ? "保存中…" : "保存"}
                        </button>
                      </div>
                      {communityNameError && <p className="konote-error">{communityNameError}</p>}
                    </div>
                  ) : (
                    <div className="konote-modal-title-row">
                      <h2>{currentCommunity.name}</h2>
                      <button
                        type="button"
                        className="konote-edit-btn"
                        onClick={startEditCommunityName}
                        aria-label="コミュニティ名を変更"
                        title="コミュニティ名を変更"
                      >
                        ✎
                      </button>
                    </div>
                  )}
                  <button
                    className="konote-modal-close"
                    onClick={() => setShowMembersModal(false)}
                    aria-label="閉じる"
                  >
                    ✕
                  </button>
                </div>

                <label className="konote-field-label">メンバー</label>
                <div className="konote-member-list">
                  {communityMembers.map((m) => (
                    <div className="konote-member-row" key={m.user_id}>
                      <span
                        className="konote-avatar konote-member-avatar"
                        style={{ background: colorForName(m.display_name) }}
                      >
                        {(m.display_name || "?").charAt(0)}
                      </span>
                      <span className="konote-member-name">{m.display_name}</span>
                    </div>
                  ))}
                </div>

                <label className="konote-field-label">招待コード</label>
                <div className="konote-community-row">
                  <input className="konote-auth-input" value={currentCommunity.invite_code} readOnly />
                  <button
                    type="button"
                    className="konote-community-btn"
                    onClick={() => handleCopyText(currentCommunity.invite_code)}
                  >
                    コピー
                  </button>
                </div>

                <label className="konote-field-label">招待リンク</label>
                <div className="konote-community-row">
                  <input className="konote-auth-input" value={inviteLink} readOnly />
                  <button type="button" className="konote-community-btn" onClick={() => handleCopyText(inviteLink)}>
                    コピー
                  </button>
                </div>

                {confirmLeaveLastMember ? (
                  <div className="konote-delete-confirm">
                    <p className="konote-delete-confirm-text">
                      あなたはこのコミュニティの最後の1人です。このまま抜けるとコミュニティ自体と、中の日記・コメントがすべて削除されます。本当によろしいですか？
                    </p>
                    <div className="konote-edit-actions">
                      <button
                        className="konote-edit-cancel"
                        onClick={() => {
                          setConfirmLeaveLastMember(false);
                          setConfirmLeaveCommunity(false);
                        }}
                        disabled={leavingCommunity}
                      >
                        キャンセル
                      </button>
                      <button
                        className="konote-delete-confirm-btn"
                        onClick={() => leaveCommunityNow(true)}
                        disabled={leavingCommunity}
                      >
                        {leavingCommunity ? "処理中…" : "削除して抜ける"}
                      </button>
                    </div>
                  </div>
                ) : confirmLeaveCommunity ? (
                  <div className="konote-delete-confirm">
                    <p className="konote-delete-confirm-text">
                      本当に「{currentCommunity.name}」から抜けますか？
                    </p>
                    <div className="konote-edit-actions">
                      <button
                        className="konote-edit-cancel"
                        onClick={() => setConfirmLeaveCommunity(false)}
                        disabled={leavingCommunity}
                      >
                        キャンセル
                      </button>
                      <button
                        className="konote-delete-confirm-btn"
                        onClick={handleConfirmLeaveCommunity}
                        disabled={leavingCommunity}
                      >
                        {leavingCommunity ? "確認中…" : "抜ける"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="konote-profile-logout"
                    onClick={() => setConfirmLeaveCommunity(true)}
                  >
                    このコミュニティから抜ける
                  </button>
                )}
              </div>
            </div>
          );
        })()}
    </div>
  );
}
