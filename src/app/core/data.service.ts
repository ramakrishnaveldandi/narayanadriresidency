import { Injectable, computed, inject, signal } from '@angular/core';
import { APP_CONFIG } from '../config/app-config';
import { compareMonthsDesc, findDuplicateRef, newId, summarizeFlat } from './billing';
import type { AuditEntry, ContactInfo, MonthBill, MonthIndexEntry, MonthKey, MonthRecord, Payment } from './models';
import { AdminAuthService } from './admin-auth.service';

/** A file the admin uploaded, sent to the backend to be stored in Drive (Latest/ or History/). */
export interface UploadedFile {
  name: string;
  mimeType: string;
  data: ArrayBuffer;
}

export interface SourceFile {
  name: string;
  mimeType: string;
  base64: string;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
}

interface LocalStore {
  index?: MonthIndexEntry[];
  months: Record<MonthKey, MonthRecord>;
  /** Months deleted by the admin (static mode log; payments stay in the month file). */
  deleted?: { month: MonthKey; at: string; actor: string; reason: string }[];
  /** Important contacts edited in this browser (static mode). */
  contacts?: ContactInfo[];
}

const LOCAL_KEY = 'nrpay.local.v1';
const SNAPSHOT_KEY = 'nrpay.snapshot.v1';

/**
 * Single entry point for reading and writing data.
 *
 * - API mode (APP_CONFIG.apiUrl set): Google Apps Script web app backed by
 *   Google Sheets. Admin requests carry a Google ID token that the backend
 *   verifies (email must be the configured admin). Public reads return only the
 *   latest month.
 * - Static mode: published months are read from /public/data/*.json (committed
 *   to the repo and served by GitHub Pages). Admin changes are kept in this
 *   browser and exported as JSON files to commit.
 */
@Injectable({ providedIn: 'root' })
export class DataService {
  private readonly auth = inject(AdminAuthService);
  private readonly cache = new Map<MonthKey, MonthRecord>();
  private indexPromise?: Promise<MonthIndexEntry[]>;

  readonly mode: 'api' | 'static' = APP_CONFIG.apiUrl ? 'api' : 'static';
  /** Every published month (newest first) that this session was given. */
  private readonly allIndex = signal<MonthIndexEntry[]>([]);
  readonly latestMonth = computed(() => this.allIndex()[0]?.month ?? null);
  /** Months the current user may see: all for the admin, only the latest for residents. */
  readonly index = computed(() => {
    const all = this.allIndex();
    return this.auth.isAdmin() || !APP_CONFIG.residentsSeeLatestMonthOnly ? all : all.slice(0, 1);
  });

  /** The month to show: the requested one if this user may see it, otherwise the latest. */
  resolveMonth(requested?: string | null): MonthKey | null {
    if (requested && this.index().some((m) => m.month === requested)) return requested;
    return this.latestMonth();
  }

  private canSee(month: MonthKey): boolean {
    return this.auth.isAdmin() || !APP_CONFIG.residentsSeeLatestMonthOnly || month === this.latestMonth();
  }
  /** Static mode: true when this browser holds admin changes not yet exported. */
  readonly hasLocalChanges = signal(this.readLocal() !== null);

  // ------------------------------------------------------------------ reads

  /** True until the first month list has arrived (pages show a loader, not "no data"). */
  readonly indexLoading = signal(true);
  /** Error from loading the month list, if any. */
  readonly indexError = signal<string | null>(null);

  constructor() {
    this.restoreSnapshot();
  }

  loadIndex(force = false): Promise<MonthIndexEntry[]> {
    if (!this.indexPromise || force) {
      if (!this.allIndex().length) this.indexLoading.set(true);
      this.indexError.set(null);
      this.indexPromise = this.fetchIndex()
        .then((list) => {
          const sorted = [...list].sort((a, b) => compareMonthsDesc(a.month, b.month));
          this.allIndex.set(sorted);
          return sorted;
        })
        .catch((e: Error) => {
          // With a saved copy on screen, keep showing it rather than an error.
          if (!this.allIndex().length) this.indexError.set(e.message || 'Could not load data.');
          this.indexPromise = undefined; // allow a retry
          throw e;
        })
        .finally(() => this.indexLoading.set(false));
    }
    return this.indexPromise;
  }

  async getMonth(month: MonthKey, force = false): Promise<MonthRecord | null> {
    // Saved copy from the last visit: show it now, without waiting for the network.
    if (!force && this.allIndex().length && this.cache.has(month) && this.canSee(month)) return this.cache.get(month)!;
    await this.loadIndex();
    if (!this.canSee(month)) return null;
    if (!force && this.cache.has(month)) return this.cache.get(month)!;
    let record: MonthRecord | null;
    if (this.mode === 'api') {
      record = await this.apiRead<MonthRecord | null>({ action: 'month', month });
    } else {
      record = this.readLocal()?.months[month] ?? (await this.fetchJson<MonthRecord>(`${APP_CONFIG.dataPath}/${month}.json`));
    }
    if (record) {
      record.payments ??= [];
      record.audit ??= [];
      this.cache.set(month, record);
    }
    return record;
  }

  async getAllMonths(): Promise<MonthRecord[]> {
    await this.loadIndex();
    const records = await Promise.all(this.index().map((m) => this.getMonth(m.month)));
    return records.filter((r): r is MonthRecord => !!r);
  }

  // ------------------------------------------------------------- admin writes

  /**
   * Publishes a reviewed month. `markPaid` = flats marked paid ("P") in the sheet's Status
   * column: each gets a verified payment for its remaining balance.
   */
  async publishMonth(bill: MonthBill, correctionReason?: string, upload?: UploadedFile, markPaid: string[] = []): Promise<void> {
    this.auth.requireAdmin();
    const existing = (await this.loadIndex()).some((m) => m.month === bill.month);
    if (existing && !correctionReason?.trim()) {
      throw new Error(`${bill.month} is already published. Enter a correction reason to replace it.`);
    }
    if (this.mode === 'api') {
      const sourceFile = upload ? { name: upload.name, mimeType: upload.mimeType, base64: toBase64(upload.data) } : undefined;
      await this.apiPost({ action: 'publishMonth', bill, correctionReason, sourceFile, markPaid });
    } else {
      const store = this.ensureLocal();
      const prev = store.months[bill.month] ?? (await this.getMonth(bill.month));
      const version = (prev?.bill.version ?? 0) + 1;
      const record: MonthRecord = {
        bill: { ...bill, version, publishedBy: this.auth.actor() },
        payments: prev?.payments ?? [],
        audit: [...(prev?.audit ?? [])],
      };
      record.audit.push(
        this.audit(existing ? 'correct-month' : 'publish', bill.month, existing ? `v${version}: ${correctionReason}` : `${bill.flats.length} flats from ${bill.source.fileName}`),
      );
      this.applySheetPaid(record, markPaid);
      store.months[bill.month] = record;
      const index = (store.index ?? [...this.index()]).filter((m) => m.month !== bill.month);
      index.push({ month: bill.month, title: bill.title });
      store.index = index;
      this.writeLocal(store);
    }
    this.cache.delete(bill.month);
    await this.loadIndex(true);
  }

  /** Static mode: verified payments for flats marked "P" in the sheet (balance due only). */
  private applySheetPaid(record: MonthRecord, flats: string[]): void {
    const now = new Date().toISOString();
    let n = 0;
    for (const flat of flats) {
      const s = summarizeFlat(record, flat, APP_CONFIG.paidTolerance);
      if (s.outstanding <= APP_CONFIG.paidTolerance) continue;
      record.payments.push({
        id: newId(), month: record.bill.month, flat, amount: s.outstanding, paidAt: now.slice(0, 10),
        mode: 'Sheet status', source: 'sheet', verified: true, note: `Status "P" in ${record.bill.source.fileName}`,
        recordedAt: now, recordedBy: this.auth.actor(),
      });
      n++;
    }
    if (n) record.audit.push(this.audit('mark-paid-from-sheet', record.bill.month, `${n} flats marked Paid from the sheet's Status column`));
  }

  /**
   * Deletes a published month so it can be corrected and uploaded again.
   * Payments recorded for the month are kept and reappear when it is re-published.
   * Residents always see the newest remaining month.
   *  - API mode: the month's data file and Excel go to the Google Drive Trash; if it was
   *    the latest month, the previous month's files move back from History to Latest.
   *  - Static mode: the month is removed from this browser's index (export to publish).
   */
  async deleteMonth(month: MonthKey, reason: string): Promise<void> {
    this.auth.requireAdmin();
    if (!reason.trim()) throw new Error('Enter a reason for deleting this month.');
    const index = await this.loadIndex();
    if (!index.some((m) => m.month === month)) throw new Error(`${month} is not published.`);
    if (this.mode === 'api') {
      await this.apiPost({ action: 'deleteMonth', month, reason });
    } else {
      const store = this.ensureLocal();
      store.index = (store.index ?? [...this.allIndex()]).filter((m) => m.month !== month);
      delete store.months[month];
      store.deleted = [...(store.deleted ?? []), { month, at: new Date().toISOString(), actor: this.auth.actor(), reason }];
      this.writeLocal(store);
    }
    this.cache.delete(month);
    await this.loadIndex(true);
  }

  async addPayment(input: Omit<Payment, 'id' | 'recordedAt' | 'recordedBy'>): Promise<Payment> {
    if (input.source !== 'resident') this.auth.requireAdmin();
    if (!(input.amount > 0)) throw new Error('Amount must be greater than zero.');
    const dup = await this.findDuplicate(input.txnRef);
    if (dup) throw new Error(`Reference ${input.txnRef} is already recorded for flat ${dup.flat} (${dup.month}).`);
    const payment: Payment = {
      ...input,
      txnRef: input.txnRef?.trim() || undefined,
      id: newId(),
      recordedAt: new Date().toISOString(),
      recordedBy: input.source === 'resident' ? 'resident' : this.auth.actor(),
    };
    if (this.mode === 'api') {
      await this.apiPost({ action: input.source === 'resident' ? 'submitPayment' : 'addPayment', payment });
    } else {
      await this.mutateLocal(payment.month, (r) => {
        r.payments.push(payment);
        r.audit.push(this.audit('add-payment', payment.month, `Flat ${payment.flat}: ₹${payment.amount} ref ${payment.txnRef ?? '-'} (${payment.source})`));
      });
    }
    this.cache.delete(payment.month);
    return payment;
  }

  async verifyPayment(month: MonthKey, id: string): Promise<void> {
    await this.updatePayment(month, id, { verified: true }, 'verify-payment', 'Verified');
  }

  async voidPayment(month: MonthKey, id: string, reason: string): Promise<void> {
    if (!reason.trim()) throw new Error('A reason is required to void a payment.');
    await this.updatePayment(month, id, { voided: true, voidReason: reason }, 'void-payment', reason);
  }

  private async updatePayment(month: MonthKey, id: string, patch: Partial<Payment>, action: string, reason: string): Promise<void> {
    this.auth.requireAdmin();
    if (this.mode === 'api') {
      await this.apiPost({ action: 'updatePayment', month, id, patch, reason });
    } else {
      await this.mutateLocal(month, (r) => {
        const p = r.payments.find((x) => x.id === id);
        if (!p) throw new Error('Payment not found.');
        Object.assign(p, patch);
        r.audit.push(this.audit(action, month, `Flat ${p.flat} ₹${p.amount} ref ${p.txnRef ?? '-'}: ${reason}`));
      });
    }
    this.cache.delete(month);
  }

  async findDuplicate(ref: string | undefined): Promise<Payment | undefined> {
    if (!ref?.trim()) return undefined;
    const all = await this.getAllMonths();
    return findDuplicateRef(all.flatMap((r) => r.payments), ref);
  }

  // ------------------------------------------------------ important contacts

  /**
   * The "Important contacts & information" list. Not tied to a month, so it never moves:
   *  - API mode: the "Contacts" tab of the backend's Google Sheet.
   *  - Static mode: public/data/contacts.json (admin edits stay in this browser until exported).
   */
  async getContacts(): Promise<ContactInfo[]> {
    if (this.mode === 'api') return (await this.apiGet<ContactInfo[]>({ action: 'contacts' })) ?? [];
    const local = this.readLocal()?.contacts;
    if (local) return local;
    return (await this.fetchJson<ContactInfo[]>(`${APP_CONFIG.dataPath}/contacts.json`)) ?? [];
  }

  /** Admin: replaces the whole list (in display order) and returns it as saved. */
  async saveContacts(list: ContactInfo[]): Promise<ContactInfo[]> {
    this.auth.requireAdmin();
    const clean = list.map((c) => ({
      ...c,
      category: c.category.trim() || 'Other',
      name: c.name.trim(),
      phone: c.phone?.trim() || undefined,
      altPhone: c.altPhone?.trim() || undefined,
      details: c.details?.trim() || undefined,
    }));
    if (this.mode === 'api') return this.apiPost<ContactInfo[]>({ action: 'saveContacts', contacts: clean });
    const store = this.ensureLocal();
    store.contacts = clean;
    this.writeLocal(store);
    return clean;
  }

  // ------------------------------------------------------------ Google Drive

  /** Original Excel sheet stored in Drive for a month. Admin only, API mode only. */
  async getSourceFile(month: MonthKey): Promise<SourceFile | null> {
    this.auth.requireAdmin();
    if (this.mode !== 'api') return null;
    return this.apiPost<SourceFile | null>({ action: 'sourceFile', month });
  }

  listDriveFiles(): Promise<DriveFile[]> {
    this.auth.requireAdmin();
    if (this.mode !== 'api') return Promise.reject(new Error('Google Drive import needs the Apps Script backend (apiUrl).'));
    return this.apiPost<DriveFile[]>({ action: 'listDriveFiles' });
  }

  async downloadDriveFile(id: string): Promise<{ name: string; mimeType: string; data: ArrayBuffer }> {
    this.auth.requireAdmin();
    const res = await this.apiPost<{ name: string; mimeType: string; base64: string }>({ action: 'getDriveFile', id });
    const bin = atob(res.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { name: res.name, mimeType: res.mimeType, data: bytes.buffer };
  }

  // ------------------------------------------------- static-mode export/reset

  /** Files to commit under public/data/ to publish static-mode changes. */
  async exportStaticFiles(): Promise<{ name: string; content: string }[]> {
    const index = await this.loadIndex(true);
    const files = [{ name: 'index.json', content: JSON.stringify({ months: index }, null, 2) + '\n' }];
    const local = this.readLocal();
    for (const month of Object.keys(local?.months ?? {})) {
      files.push({ name: `${month}.json`, content: JSON.stringify(local!.months[month], null, 2) + '\n' });
    }
    if (local?.contacts) files.push({ name: 'contacts.json', content: JSON.stringify(local.contacts, null, 2) + '\n' });
    return files;
  }

  discardLocalChanges(): void {
    try {
      localStorage.removeItem(LOCAL_KEY);
    } catch {
      /* storage unavailable */
    }
    this.cache.clear();
    this.hasLocalChanges.set(false);
    void this.loadIndex(true);
  }

  // ------------------------------------------------- fast first paint (residents)

  /** Fresh copy of a month that replaced a cached one: pages showing that month swap to it. */
  readonly monthUpdated = signal<MonthRecord | null>(null);

  private putFresh(record: MonthRecord): void {
    record.payments ??= [];
    record.audit ??= [];
    const old = this.cache.get(record.bill.month);
    this.cache.set(record.bill.month, record);
    if (old && JSON.stringify(old) !== JSON.stringify(record)) this.monthUpdated.set(record);
  }

  /** Residents only: the last month list + latest month, so the next visit renders instantly. */
  private saveSnapshot(index: MonthIndexEntry[], record: MonthRecord | null): void {
    if (this.auth.isAdmin()) return;
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ index, record }));
    } catch {
      /* storage full or blocked: just no instant load next time */
    }
  }

  private restoreSnapshot(): void {
    if (this.mode !== 'api' || this.auth.isAdmin()) return;
    try {
      const snap = JSON.parse(localStorage.getItem(SNAPSHOT_KEY) ?? 'null') as { index: MonthIndexEntry[]; record: MonthRecord | null } | null;
      if (!snap?.index?.length || !snap.record?.bill) return;
      this.allIndex.set([...snap.index].sort((a, b) => compareMonthsDesc(a.month, b.month)));
      this.cache.set(snap.record.bill.month, snap.record);
      this.indexLoading.set(false);
    } catch {
      /* corrupt snapshot: load normally */
    }
  }

  // ---------------------------------------------------------------- helpers

  private audit(action: string, month: MonthKey, details: string): AuditEntry {
    return { at: new Date().toISOString(), actor: this.auth.actor(), action, month, details };
  }

  private async fetchIndex(): Promise<MonthIndexEntry[]> {
    if (this.mode === 'api') {
      // One round trip for the first screen: month list + latest month together.
      let latest: { index: MonthIndexEntry[]; record: MonthRecord | null };
      try {
        latest = await this.apiRead<{ index: MonthIndexEntry[]; record: MonthRecord | null }>({ action: 'latest' });
      } catch (e) {
        // Backend not redeployed yet: fall back to the older two-call flow.
        if (/unknown action/i.test((e as Error).message)) return this.apiRead<MonthIndexEntry[]>({ action: 'index' });
        throw e;
      }
      if (latest.record) this.putFresh(latest.record);
      this.saveSnapshot(latest.index, latest.record);
      return latest.index;
    }
    const local = this.readLocal()?.index;
    if (local) return local;
    const res = await this.fetchJson<{ months: MonthIndexEntry[] }>(`${APP_CONFIG.dataPath}/index.json`);
    return res?.months ?? [];
  }

  private async fetchJson<T>(path: string): Promise<T | null> {
    const res = await fetch(path, { cache: 'no-cache' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Could not load ${path} (${res.status})`);
    return (await res.json()) as T;
  }

  private async apiGet<T>(params: Record<string, string>): Promise<T> {
    const url = `${APP_CONFIG.apiUrl}?${new URLSearchParams(params).toString()}`;
    return this.unwrap<T>(await fetch(url));
  }

  /** Admin reads go by POST with the ID token (so the server returns all months); others by GET. */
  private apiRead<T>(params: Record<string, string>): Promise<T> {
    return this.auth.isAdmin() ? this.apiPost<T>(params) : this.apiGet<T>(params);
  }

  /** Call after sign-in / sign-out so the visible months refresh. */
  refreshForSession(): Promise<MonthIndexEntry[]> {
    this.cache.clear();
    return this.loadIndex(true);
  }

  private async apiPost<T>(body: Record<string, unknown>): Promise<T> {
    // text/plain avoids a CORS preflight, which Apps Script web apps do not answer.
    const res = await fetch(APP_CONFIG.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...body, idToken: this.auth.idToken(), actor: this.auth.actor() }),
    });
    return this.unwrap<T>(res);
  }

  private async unwrap<T>(res: Response): Promise<T> {
    if (!res.ok) throw new Error(`Server error (${res.status})`);
    const json = (await res.json()) as { ok: boolean; data?: T; error?: string };
    if (!json.ok) throw new Error(json.error ?? 'Request failed');
    return json.data as T;
  }

  private async mutateLocal(month: MonthKey, fn: (r: MonthRecord) => void): Promise<void> {
    const store = this.ensureLocal();
    const record = store.months[month] ?? structuredClone(await this.getMonth(month));
    if (!record) throw new Error(`Month ${month} is not published.`);
    fn(record);
    store.months[month] = record;
    this.writeLocal(store);
  }

  private readLocal(): LocalStore | null {
    try {
      const raw = localStorage.getItem(LOCAL_KEY);
      return raw ? (JSON.parse(raw) as LocalStore) : null;
    } catch {
      return null;
    }
  }

  private ensureLocal(): LocalStore {
    return this.readLocal() ?? { months: {} };
  }

  private writeLocal(store: LocalStore): void {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(store));
    } catch {
      throw new Error('Could not save in this browser (storage blocked or full).');
    }
    this.hasLocalChanges.set(true);
  }
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
