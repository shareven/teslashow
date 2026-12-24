import pool from '@/lib/db';
import { FootprintPaths } from '@/types';

// 中间密度轨迹表：原始 positions 每隔 N 个点取一个 + 每个行程的起止点
export const FOOTPRINT_SAMPLE_EVERY = 10;
// 粗略层目标点数（约 3 万个点足够画出整体足迹）
const COARSE_TARGET_POINTS = 30000;
// 细节层最多返回的点数（控制单次重绘的折线规模，避免拖垮渲染进程）
const DETAIL_MAX_POINTS = 20000;
// 增量刷新的最小间隔
const REFRESH_INTERVAL_MS = 60_000;

const TABLE = 'teslashow_footprint_points';

export interface FootprintFilter {
  startDate?: string | null;
  endDate?: string | null;
  carId?: number | null;
}

export interface FootprintBBox {
  swLat: number;
  swLng: number;
  neLat: number;
  neLng: number;
}

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${TABLE} (
    position_id integer PRIMARY KEY,
    drive_id integer NOT NULL,
    car_id integer NOT NULL,
    drive_start_date timestamp NOT NULL,
    latitude double precision NOT NULL,
    longitude double precision NOT NULL,
    is_endpoint boolean NOT NULL
  )
`;

const INDEX_SQL = [
  `CREATE INDEX IF NOT EXISTS ${TABLE}_lat_lng_idx ON ${TABLE} (latitude, longitude)`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_drive_idx ON ${TABLE} (drive_id)`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_date_idx ON ${TABLE} (drive_start_date)`,
];

// byIds=true 时只补指定行程（增量刷新），否则全量构建
const insertSql = (byIds: boolean) => `
  INSERT INTO ${TABLE} (position_id, drive_id, car_id, drive_start_date, latitude, longitude, is_endpoint)
  SELECT
    p.id, d.id, d.car_id, d.start_date,
    round(p.latitude::numeric, 6)::double precision,
    round(p.longitude::numeric, 6)::double precision,
    (p.id = d.start_position_id OR p.id = d.end_position_id)
  FROM drives d
  JOIN positions p ON p.drive_id = d.id
  WHERE d.end_date IS NOT NULL
    AND p.latitude IS NOT NULL
    AND p.longitude IS NOT NULL
    AND (p.id % $1::int = 0 OR p.id = d.start_position_id OR p.id = d.end_position_id)
    ${byIds ? 'AND d.id = ANY($2::int[])' : ''}
  ON CONFLICT (position_id) DO NOTHING
`;

let lastEnsureAt = 0;
let lastResult = false;
let inflight: Promise<boolean> | null = null;

async function refreshIncremental(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const { rows } = await pool.query(
      `SELECT d.id FROM drives d
       WHERE d.end_date IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM ${TABLE} t WHERE t.drive_id = d.id)
       ORDER BY d.id LIMIT 200`
    );
    if (rows.length === 0) return;
    const ids = rows.map((r) => Number(r.id));
    const res = await pool.query(insertSql(true), [FOOTPRINT_SAMPLE_EVERY, ids]);
    // 没有新点可插入（如剩余行程都没有位置点）时停止，避免空转
    if (res.rowCount === 0 || rows.length < 200) return;
  }
}

async function doEnsure(): Promise<boolean> {
  try {
    await pool.query(CREATE_TABLE_SQL);
    const { rows } = await pool.query(`SELECT 1 FROM ${TABLE} LIMIT 1`);
    const isEmpty = rows.length === 0;

    if (isEmpty) {
      const startedAt = Date.now();
      const res = await pool.query(insertSql(false), [FOOTPRINT_SAMPLE_EVERY]);
      console.log(`[footprint] 轨迹表全量构建完成: ${res.rowCount} 点, 耗时 ${Date.now() - startedAt}ms`);
    }

    for (const sql of INDEX_SQL) {
      await pool.query(sql);
    }

    if (!isEmpty) {
      const startedAt = Date.now();
      await refreshIncremental();
      const elapsed = Date.now() - startedAt;
      if (elapsed > 200) {
        console.log(`[footprint] 轨迹表增量刷新耗时 ${elapsed}ms`);
      }
    }
    return true;
  } catch (err) {
    console.error('[footprint] 轨迹表准备失败，回退到原始 positions 查询:', err);
    return false;
  }
}

/**
 * 确保轨迹表存在且已补齐新行程；60s 内重复调用直接返回上次结果。
 * 返回 false 表示表不可用，调用方应回退到原始查询。
 */
export function ensureFootprintTable(): Promise<boolean> {
  if (inflight) return inflight;
  if (Date.now() - lastEnsureAt < REFRESH_INTERVAL_MS && lastResult) {
    return Promise.resolve(true);
  }
  inflight = doEnsure()
    .then((ok) => {
      lastEnsureAt = Date.now();
      lastResult = ok;
      return ok;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * 追加时间/车辆过滤条件（直接比较裸列，才能用上索引）。
 * @param dateCol 形如 "d.start_date" 或 "drive_start_date"
 */
export function appendFootprintFilter(
  filter: FootprintFilter,
  dateCol: string,
  carCol: string,
  params: unknown[]
): string {
  let sql = '';
  if (filter.startDate) {
    params.push(filter.startDate);
    sql += ` AND ${dateCol} >= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (filter.endDate) {
    params.push(filter.endDate);
    sql += ` AND ${dateCol} <= ($${params.length}::timestamptz AT TIME ZONE 'UTC')`;
  }
  if (filter.carId !== null && filter.carId !== undefined) {
    params.push(filter.carId);
    sql += ` AND ${carCol} = $${params.length}`;
  }
  return sql;
}

/** 根据估算点数决定抽样步长，使返回点数保持在 3 万左右 */
export function sampleEveryFor(estRawPoints: number, base: number): number {
  if (estRawPoints <= 0) return base;
  const every = Math.round(estRawPoints / base / COARSE_TARGET_POINTS);
  return Math.min(1000, Math.max(1, every));
}

/** 粗略层：按行程分组、按时间排序的采样轨迹 */
export async function queryFootprintPaths(filter: FootprintFilter, sampleEvery: number): Promise<FootprintPaths> {
  const params: unknown[] = [sampleEvery];
  const where = appendFootprintFilter(filter, 'drive_start_date', 'car_id', params);
  const { rows } = await pool.query(
    `SELECT drive_id, latitude, longitude
     FROM ${TABLE}
     WHERE (position_id % $1::int = 0 OR is_endpoint)${where}
     ORDER BY position_id`,
    params
  );
  return rowsToPaths(rows);
}

/** 细节层：视野 bbox 内的轨迹；truncated 表示点数超限被截断 */
export async function queryFootprintDetail(
  filter: FootprintFilter,
  bbox: FootprintBBox,
  sampleEvery: number
): Promise<{ paths: FootprintPaths; truncated: boolean }> {
  const empty = { paths: [] as FootprintPaths, truncated: false };
  try {
    const params: unknown[] = [bbox.swLat, bbox.neLat, bbox.swLng, bbox.neLng, sampleEvery];
    const where = appendFootprintFilter(filter, 'drive_start_date', 'car_id', params);
    const { rows } = await pool.query(
      `SELECT drive_id, latitude, longitude
       FROM ${TABLE}
       WHERE latitude BETWEEN $1 AND $2
         AND longitude BETWEEN $3 AND $4
         AND (position_id % $5::int = 0 OR is_endpoint)${where}
       ORDER BY position_id
       LIMIT ${DETAIL_MAX_POINTS + 1}`,
      params
    );
    const truncated = rows.length > DETAIL_MAX_POINTS;
    return { paths: rowsToPaths(truncated ? rows.slice(0, DETAIL_MAX_POINTS) : rows), truncated };
  } catch (err) {
    console.error('[footprint] 查询细节轨迹失败:', err);
    return empty;
  }
}

/** 轨迹表不可用时的兜底：直接从 positions 采样（无空间索引，只能全表扫） */
export async function queryRawFootprintPaths(filter: FootprintFilter, sampleEvery: number): Promise<FootprintPaths> {
  const params: unknown[] = [sampleEvery];
  const where = appendFootprintFilter(filter, 'd.start_date', 'd.car_id', params);
  const { rows } = await pool.query(
    `SELECT p.drive_id, p.latitude, p.longitude
     FROM positions p
     JOIN drives d ON p.drive_id = d.id
     WHERE d.end_date IS NOT NULL
       AND p.latitude IS NOT NULL
       AND p.longitude IS NOT NULL
       AND (p.id % $1::int = 0 OR p.id = d.start_position_id OR p.id = d.end_position_id)${where}
     ORDER BY p.id`,
    params
  );
  return rowsToPaths(rows);
}

/** 已按 position_id 排序的行 → 每个行程一条路径，点为 [lat, lng] */
export function rowsToPaths(rows: Array<{ drive_id: number | string; latitude: number | string; longitude: number | string }>): FootprintPaths {
  const paths: FootprintPaths = [];
  let currentDrive: number | null = null;
  let current: number[][] | null = null;
  for (const row of rows) {
    const driveId = Number(row.drive_id);
    if (!current || currentDrive !== driveId) {
      current = [];
      paths.push(current);
      currentDrive = driveId;
    }
    current.push([Number(row.latitude), Number(row.longitude)]);
  }
  return paths.filter((points) => points.length >= 2);
}
