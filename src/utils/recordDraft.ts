// 新增記錄 draft — what someone typed into the record form, kept on this device
// until the record is saved.
//
// Why: in production a save failed (a dropped connection) and the form closed,
// throwing away two minutes of typing. Now the form stays open on failure, and
// this draft also survives a reload or closing the app.
//
// Stored in localStorage under the signed-in user's id, so it never shows up
// for someone else on the same browser. Guests get no draft: guest data lives
// only in the tab (CLAUDE.md, 訪客模式). The photo is not kept (it can be
// megabytes); `hadPhoto` lets the form ask for it again.
//
// `clientId` is the save's own record id (apiService.createIntimateRecord):
// keeping it with the draft means saving a restored draft whose first save did
// reach the server finds that record instead of making a second one.

export interface RecordDraftFields {
  date: string;
  time: string;
  mood: string;
  notes: string;
  description: string;
  duration: string;
  location: string;
  roleplayScript: string;
}

export interface RecordDraft {
  v: 1;
  clientId: string;
  form: RecordDraftFields;
  hadPhoto: boolean;
  savedAt: string;
}

// A draft older than this is more likely forgotten than wanted.
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const key = (userId: string) => `twogether.recordDraft:${userId}`;

export function draftHasContent(form: Partial<RecordDraftFields>): boolean {
  return [form.notes, form.description, form.duration, form.location, form.roleplayScript]
    .some((v) => (v || '').trim().length > 0);
}

export function loadRecordDraft(userId: string | null | undefined): RecordDraft | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(key(userId));
    if (!raw) return null;
    const draft = JSON.parse(raw) as RecordDraft;
    if (draft?.v !== 1 || !draft.form || !draft.clientId) return null;
    if (Date.now() - new Date(draft.savedAt).getTime() > MAX_AGE_MS) {
      localStorage.removeItem(key(userId));
      return null;
    }
    return draftHasContent(draft.form) ? draft : null;
  } catch {
    return null; // private mode, blocked storage, or a corrupt value
  }
}

export function saveRecordDraft(
  userId: string | null | undefined,
  clientId: string,
  form: RecordDraftFields,
  hadPhoto: boolean,
): void {
  if (!userId) return;
  try {
    if (!draftHasContent(form)) {
      localStorage.removeItem(key(userId));
      return;
    }
    const draft: RecordDraft = { v: 1, clientId, form, hadPhoto, savedAt: new Date().toISOString() };
    localStorage.setItem(key(userId), JSON.stringify(draft));
  } catch {
    // Quota or blocked storage: the open form still holds everything.
  }
}

export function clearRecordDraft(userId: string | null | undefined): void {
  if (!userId) return;
  try {
    localStorage.removeItem(key(userId));
  } catch {
    // ignore
  }
}
