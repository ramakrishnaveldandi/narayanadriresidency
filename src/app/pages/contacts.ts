import { Component, computed, inject, resource, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AdminAuthService } from '../core/admin-auth.service';
import { newId } from '../core/billing';
import { DataService } from '../core/data.service';
import type { ContactInfo } from '../core/models';
import { PageLoader } from '../shared/page-loader';

/** Suggested group names (the admin can type any other). */
const CATEGORIES = [
  'Emergency',
  'Association committee',
  'Security / Watchman',
  'Electrician',
  'Plumber',
  'Carpenter',
  'Painter',
  'Cloth hangers / Grills',
  'Packers & Movers',
  'Lift maintenance',
  'Water tanker',
  'Gas cylinder',
  'Internet / Cable TV',
  'Pest control',
  'Housekeeping / Cleaning',
  'Important information',
  'Other',
];

const PHONE = /^[0-9+\-() ]{3,20}$/;

@Component({
  selector: 'app-contacts',
  imports: [FormsModule, PageLoader],
  template: `
    <div class="row" style="align-items:flex-end;margin-bottom:16px">
      <div class="spacer">
        <h1>Important contacts</h1>
        <div class="muted">Electricians, plumbers, movers and other useful numbers and information</div>
      </div>
      @if (auth.isAdmin() && !editing()) {
        <button class="btn primary" type="button" (click)="startEdit()" [disabled]="contacts.isLoading()">Add / edit entries</button>
      }
    </div>

    @if (message()) {
      <div class="alert ok">{{ message() }}</div>
    }
    @if (error()) {
      <div class="alert error">{{ error() }}</div>
    }

    @if (editing()) {
      <section class="card stack">
        <div class="row">
          <h2 class="spacer">Edit entries ({{ draft().length }})</h2>
          <button class="btn sm" type="button" (click)="add()">+ Add entry</button>
        </div>
        <p class="small muted" style="margin:0">
          Entries are shown grouped by category, in this order. Phone is optional, so you can also add plain information
          (for example garbage collection timings).
        </p>
        <datalist id="contact-categories">
          @for (c of categories; track c) {
            <option [value]="c"></option>
          }
        </datalist>
        @for (c of draft(); track c.id; let i = $index, first = $first, last = $last) {
          <div class="entry" [class.bad]="problem(c)">
            <div class="form-grid">
              <label class="field">Category <input list="contact-categories" [(ngModel)]="c.category" placeholder="e.g. Plumber" /></label>
              <label class="field">Name / title <input [(ngModel)]="c.name" placeholder="e.g. Ravi (plumber)" /></label>
              <label class="field">Phone <input type="tel" [(ngModel)]="c.phone" placeholder="e.g. 98765 43210" /></label>
              <label class="field">Other phone <input type="tel" [(ngModel)]="c.altPhone" placeholder="optional" /></label>
            </div>
            <label class="field">Details <textarea rows="2" [(ngModel)]="c.details" placeholder="Area, timings, charges or any information"></textarea></label>
            <div class="row small">
              @if (problem(c); as p) {
                <span class="spacer" style="color:var(--bad)">{{ p }}</span>
              } @else {
                <span class="spacer"></span>
              }
              <button class="btn sm" type="button" (click)="move(i, -1)" [disabled]="first" aria-label="Move up">↑</button>
              <button class="btn sm" type="button" (click)="move(i, 1)" [disabled]="last" aria-label="Move down">↓</button>
              <button class="btn sm danger" type="button" (click)="remove(i)">Delete</button>
            </div>
          </div>
        } @empty {
          <div class="empty">No entries yet. Click <strong>+ Add entry</strong>.</div>
        }
        <div class="row">
          <button class="btn primary" type="button" (click)="save()" [disabled]="busy() || hasProblems()">
            {{ busy() ? 'Saving…' : 'Save' }}
          </button>
          <button class="btn" type="button" (click)="cancel()" [disabled]="busy()">Cancel</button>
          @if (draft().length) {
            <button class="btn sm" type="button" (click)="add()">+ Add entry</button>
          }
        </div>
      </section>
    } @else if (contacts.isLoading()) {
      <app-page-loader message="Loading contacts…" />
    } @else if (contacts.error()) {
      <div class="alert error">
        Could not load contacts: {{ loadError() }}
        <button class="btn sm" type="button" (click)="error.set(''); contacts.reload()">Try again</button>
      </div>
    } @else if (!list().length) {
      <div class="empty card">
        No contacts have been added yet.
        @if (auth.isAdmin()) {
          Click <strong>Add / edit entries</strong> to add the first one.
        }
      </div>
    } @else {
      <div class="row" style="margin-bottom:12px">
        <input
          type="search"
          placeholder="Search (e.g. plumber, electrician)"
          aria-label="Search contacts"
          [value]="query()"
          (input)="query.set($any($event.target).value)"
          style="flex:1;max-width:360px"
        />
      </div>
      @for (g of groups(); track g.category) {
        <h3 class="muted small" style="margin-top:8px">{{ g.category }}</h3>
        <div class="grid">
          @for (c of g.items; track c.id) {
            <div class="card contact">
              <strong>{{ c.name }}</strong>
              @if (c.details) {
                <div class="small details">{{ c.details }}</div>
              }
              @if (c.phone || c.altPhone) {
                <div class="row" style="gap:8px;margin-top:8px">
                  @if (c.phone) {
                    <a class="btn sm" [href]="tel(c.phone)">📞 {{ c.phone }}</a>
                  }
                  @if (c.altPhone) {
                    <a class="btn sm" [href]="tel(c.altPhone)">📞 {{ c.altPhone }}</a>
                  }
                </div>
              }
            </div>
          }
        </div>
      } @empty {
        <div class="empty card">Nothing matches "{{ query() }}".</div>
      }
    }
  `,
  styles: `
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; margin-bottom: 8px; }
    .contact { margin-bottom: 0; }
    .details { white-space: pre-line; margin-top: 4px; color: var(--muted); }
    .entry { border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; }
    .entry.bad { border-color: var(--bad); }
    .entry .field { margin-bottom: 8px; }
  `,
})
export class Contacts {
  protected readonly data = inject(DataService);
  protected readonly auth = inject(AdminAuthService);
  protected readonly categories = CATEGORIES;

  protected readonly contacts = resource({ loader: () => this.data.getContacts() });
  protected readonly query = signal('');
  protected readonly editing = signal(false);
  protected readonly draft = signal<ContactInfo[]>([]);
  protected readonly busy = signal(false);
  protected readonly message = signal('');
  protected readonly error = signal('');

  // value() throws while the resource is in an error state, so check hasValue() first.
  protected readonly list = computed(() => (this.contacts.hasValue() ? this.contacts.value() : []));
  protected readonly loadError = computed(() => {
    const e = this.contacts.error();
    if (!e) return '';
    const msg = (e as Error).message || String(e);
    return /unknown action/i.test(msg)
      ? 'The server does not support contacts yet. Redeploy the Apps Script with the latest Code.gs (Deploy → Manage deployments → Edit → New version → Deploy).'
      : msg;
  });

  /** Groups in the order their first entry appears (the admin controls the order). */
  protected readonly groups = computed(() => {
    const q = this.query().trim().toLowerCase();
    const map = new Map<string, ContactInfo[]>();
    for (const c of this.list()) {
      const hay = `${c.category} ${c.name} ${c.details ?? ''} ${c.phone ?? ''} ${c.altPhone ?? ''}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      const items = map.get(c.category) ?? [];
      items.push(c);
      map.set(c.category, items);
    }
    return [...map].map(([category, items]) => ({ category, items }));
  });

  protected tel(phone: string): string {
    return 'tel:' + phone.replace(/[^0-9+]/g, '');
  }

  // ------------------------------------------------------------- admin editing

  protected startEdit(): void {
    // Never start from an empty list after a failed load: saving would wipe the real entries.
    if (this.contacts.error()) {
      this.error.set(`Can't edit until the current list loads. ${this.loadError()}`);
      return;
    }
    this.draft.set(this.list().map((c) => ({ ...c })));
    if (!this.draft().length) this.add();
    this.message.set('');
    this.error.set('');
    this.editing.set(true);
  }

  protected add(): void {
    const last = this.draft().at(-1);
    this.draft.update((d) => [...d, { id: newId('c'), category: last?.category ?? '', name: '', phone: '', altPhone: '', details: '' }]);
  }

  protected remove(i: number): void {
    this.draft.update((d) => d.filter((_, j) => j !== i));
  }

  protected move(i: number, by: number): void {
    this.draft.update((d) => {
      const next = [...d];
      [next[i], next[i + by]] = [next[i + by], next[i]];
      return next;
    });
  }

  protected problem(c: ContactInfo): string {
    if (!c.name?.trim()) return 'Enter a name or title.';
    for (const p of [c.phone, c.altPhone]) {
      if (p?.trim() && !PHONE.test(p.trim())) return `"${p}" is not a valid phone number.`;
    }
    return '';
  }

  protected hasProblems(): boolean {
    return this.draft().some((c) => !!this.problem(c));
  }

  protected cancel(): void {
    this.editing.set(false);
    this.error.set('');
  }

  protected async save(): Promise<void> {
    if (this.hasProblems()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const saved = await this.data.saveContacts(this.draft());
      this.contacts.set(saved);
      this.editing.set(false);
      this.message.set(
        `Saved ${saved.length} entries.` +
          (this.data.mode === 'static' ? ' Export the data files from Reports & backup to make them visible to everyone.' : ' Everyone can see them now.'),
      );
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }
}
