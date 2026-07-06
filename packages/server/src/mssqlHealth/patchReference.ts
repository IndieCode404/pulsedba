/**
 * SQL Server patch-compliance reference: latest CU/GDR build per major
 * version. Bundled so patch status is computed 100% locally (no internet).
 * Community-updatable via PR; users can override via the settings key
 * 'patch.reference.mssql' (JSON array in the same shape).
 * Snapshot: mid-2026. Sources: Microsoft build-version documentation.
 */
export interface PatchRef {
  /** major build prefix, e.g. '16.0' = SQL Server 2022 */
  versionPrefix: string;
  productName: string;
  latestBuild: string; // e.g. '16.0.4165.4'
  latestLabel: string; // e.g. 'CU19'
  releaseDate: string; // ISO date of the latest CU/GDR
  mainstreamEnds: string;
  extendedEnds: string;
}

export const MSSQL_PATCH_REFERENCE: PatchRef[] = [
  { versionPrefix: '17.0', productName: 'SQL Server 2025', latestBuild: '17.0.900.7', latestLabel: 'RTM CU2', releaseDate: '2026-05-15', mainstreamEnds: '2031-01-01', extendedEnds: '2036-01-01' },
  { versionPrefix: '16.0', productName: 'SQL Server 2022', latestBuild: '16.0.4185.3', latestLabel: 'CU21', releaseDate: '2026-04-10', mainstreamEnds: '2028-01-11', extendedEnds: '2033-01-11' },
  { versionPrefix: '15.0', productName: 'SQL Server 2019', latestBuild: '15.0.4430.1', latestLabel: 'CU32 + GDR', releaseDate: '2026-02-10', mainstreamEnds: '2025-02-28', extendedEnds: '2030-01-08' },
  { versionPrefix: '14.0', productName: 'SQL Server 2017', latestBuild: '14.0.3495.9', latestLabel: 'CU31 + GDR', releaseDate: '2025-10-14', mainstreamEnds: '2022-10-11', extendedEnds: '2027-10-12' },
  { versionPrefix: '13.0', productName: 'SQL Server 2016', latestBuild: '13.0.7055.9', latestLabel: 'SP3 + GDR', releaseDate: '2025-07-08', mainstreamEnds: '2021-07-13', extendedEnds: '2026-07-14' },
  { versionPrefix: '12.0', productName: 'SQL Server 2014', latestBuild: '12.0.6449.1', latestLabel: 'SP3 CU4 + GDR', releaseDate: '2024-07-09', mainstreamEnds: '2019-07-09', extendedEnds: '2024-07-09' },
];

export interface PatchStatus {
  productName: string;
  currentBuild: string;
  latestBuild: string;
  latestLabel: string;
  buildsBehind: boolean;
  patchLagDays: number; // days since the latest CU the instance is missing (0 = current)
  outOfSupport: boolean;
  extendedEnds: string;
}

function cmpBuild(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Compute patch status for a ProductVersion string (e.g. '16.0.4115.5'). */
export function computePatchStatus(
  productVersion: string,
  reference: PatchRef[] = MSSQL_PATCH_REFERENCE,
  now = new Date(),
): PatchStatus | null {
  const prefix = productVersion.split('.').slice(0, 2).join('.');
  const ref = reference.find((r) => r.versionPrefix === prefix);
  if (!ref) return null;
  const behind = cmpBuild(productVersion, ref.latestBuild) < 0;
  const lagDays = behind
    ? Math.max(1, Math.floor((now.getTime() - new Date(ref.releaseDate).getTime()) / 86400_000))
    : 0;
  return {
    productName: ref.productName,
    currentBuild: productVersion,
    latestBuild: ref.latestBuild,
    latestLabel: ref.latestLabel,
    buildsBehind: behind,
    patchLagDays: lagDays,
    outOfSupport: now > new Date(ref.extendedEnds),
    extendedEnds: ref.extendedEnds,
  };
}
