/**
 * Accepted single-leg rotation intents (ADR-0004): durable mapping from a user's
 * client intent id to the confirmed rotation preview, source/target slices, and
 * mixed rotation deal. Written only inside the admission transaction.
 */
import type { DatabaseSync } from 'node:sqlite';

export interface RotateIntentRow {
  id: string;
  fingerprint: string;
  previewId: string;
  fromSliceId: string;
  toSliceId: string;
  toAction: 'open' | 'add';
  dealId: string;
  content: unknown;
  acceptedAt: number;
}

interface DbRow {
  id: string;
  fingerprint: string;
  preview_id: string;
  from_slice_id: string;
  to_slice_id: string;
  to_action: 'open' | 'add';
  deal_id: string;
  content_json: string;
  accepted_at: number;
}

const toRow = (r: DbRow | undefined): RotateIntentRow | null => (
  r
    ? {
        id: r.id,
        fingerprint: r.fingerprint,
        previewId: r.preview_id,
        fromSliceId: r.from_slice_id,
        toSliceId: r.to_slice_id,
        toAction: r.to_action,
        dealId: r.deal_id,
        content: JSON.parse(r.content_json),
        acceptedAt: r.accepted_at,
      }
    : null
);

export class RotateIntents {
  constructor(private readonly db: DatabaseSync) {}

  get(id: string): RotateIntentRow | null {
    return toRow(this.db.prepare('SELECT * FROM rotate_intent WHERE id = ?').get(id) as unknown as DbRow | undefined);
  }

  byPreview(previewId: string): RotateIntentRow | null {
    return toRow(this.db.prepare('SELECT * FROM rotate_intent WHERE preview_id = ?').get(previewId) as unknown as DbRow | undefined);
  }

  byFromSlice(fromSliceId: string): RotateIntentRow[] {
    const rows = this.db.prepare('SELECT * FROM rotate_intent WHERE from_slice_id = ? ORDER BY accepted_at DESC, id DESC')
      .all(fromSliceId) as unknown as DbRow[];
    return rows.map((r) => toRow(r)!);
  }

  insert(row: RotateIntentRow): void {
    this.db.prepare(
      `INSERT INTO rotate_intent (id, fingerprint, preview_id, from_slice_id, to_slice_id, to_action, deal_id, content_json, accepted_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      row.id,
      row.fingerprint,
      row.previewId,
      row.fromSliceId,
      row.toSliceId,
      row.toAction,
      row.dealId,
      JSON.stringify(row.content),
      row.acceptedAt,
    );
  }
}
