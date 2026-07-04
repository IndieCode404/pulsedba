import { nowSec } from '../db/index.js';
import type { Store } from '../db/store.js';
import type { InstanceInventory } from '../connectors/types.js';

/** Persist a collected instance inventory (replaces the previous snapshot). */
export async function saveInventory(s: Store, dsId: string, inv: InstanceInventory): Promise<void> {
  await s.upsert(
    'inventory_instances',
    { ds_id: dsId },
    {
      collected_at: nowSec(),
      version: inv.version ?? null,
      edition: inv.edition ?? null,
      host_os: inv.hostOs ?? null,
      uptime_sec: inv.uptimeSec ?? null,
      properties: inv.properties ? JSON.stringify(inv.properties) : null,
    },
  );
  await s.run('DELETE FROM inventory_databases WHERE ds_id = ?', dsId);
  for (const d of inv.databases) {
    await s.run(
      `INSERT INTO inventory_databases (ds_id, name, size_bytes, state, recovery_model, owner, created, compat_level, last_backup, extra)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      dsId, d.name, d.sizeBytes ?? null, d.state ?? null, d.recoveryModel ?? null,
      d.owner ?? null, d.created ?? null, d.compatLevel ?? null, d.lastBackup ?? null,
      d.extra ? JSON.stringify(d.extra) : null,
    );
  }
}

export interface InventoryView {
  ds_id: string;
  collected_at: number;
  version: string | null;
  edition: string | null;
  host_os: string | null;
  uptime_sec: number | null;
  properties: Record<string, string>;
  databases: {
    name: string; size_bytes: number | null; state: string | null;
    recovery_model: string | null; owner: string | null; created: string | null;
    compat_level: string | null; last_backup: number | null;
  }[];
}

export async function getInventory(s: Store, dsId?: string): Promise<InventoryView[]> {
  const instances = dsId
    ? await s.all('SELECT * FROM inventory_instances WHERE ds_id = ?', dsId)
    : await s.all('SELECT * FROM inventory_instances');
  const out: InventoryView[] = [];
  for (const i of instances) {
    const dbs = await s.all(
      'SELECT name, size_bytes, state, recovery_model, owner, created, compat_level, last_backup FROM inventory_databases WHERE ds_id = ? ORDER BY size_bytes DESC',
      String(i.ds_id),
    );
    out.push({
      ds_id: String(i.ds_id),
      collected_at: Number(i.collected_at),
      version: i.version === null ? null : String(i.version),
      edition: i.edition === null ? null : String(i.edition),
      host_os: i.host_os === null ? null : String(i.host_os),
      uptime_sec: i.uptime_sec === null ? null : Number(i.uptime_sec),
      properties: i.properties ? (JSON.parse(String(i.properties)) as Record<string, string>) : {},
      databases: dbs as InventoryView['databases'],
    });
  }
  return out;
}
