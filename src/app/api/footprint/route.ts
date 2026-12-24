import { NextRequest, NextResponse } from 'next/server';
import pool from '@/lib/db';
import { validateApiAuth } from '@/lib/apiAuth';
import {
  FOOTPRINT_SAMPLE_EVERY,
  FootprintFilter,
  appendFootprintFilter,
  ensureFootprintTable,
  queryFootprintPaths,
  queryRawFootprintPaths,
  sampleEveryFor,
} from '@/lib/footprint';

export async function GET(request: NextRequest) {
  // 验证授权
  const authError = validateApiAuth(request);
  if (authError) {
    return authError;
  }
  try {
    const { searchParams } = new URL(request.url);
    const startDate = searchParams.get('start_date');
    const endDate = searchParams.get('end_date');
    const carIdParam = searchParams.get('car_id');

    let carId: number | null = null;
    if (carIdParam) {
      carId = parseInt(carIdParam, 10);
      if (!isFinite(carId)) {
        return NextResponse.json({ error: 'car_id 无效' }, { status: 400 });
      }
    }
    const filter: FootprintFilter = { startDate, endDate, carId };

    // 统计 + 估算原始点数（按车分组，因为每辆车的 efficiency 不同）
    // est_points 用行程首尾 position_id 之差估算，避免 COUNT positions
    const statsParams: unknown[] = [];
    const statsQuery = `
      SELECT
        COUNT(*) as total_drives,
        COALESCE(SUM(d.distance), 0) as total_distance,
        COALESCE(SUM(d.duration_min), 0) as total_duration,
        COALESCE(SUM((d.start_ideal_range_km - d.end_ideal_range_km) * c.efficiency), 0) as total_energy_wh,
        COALESCE(SUM(GREATEST(COALESCE(d.end_position_id, 0) - COALESCE(d.start_position_id, 0) + 1, 0)), 0) as est_points
      FROM drives d
      LEFT JOIN cars c ON d.car_id = c.id
      WHERE d.end_date IS NOT NULL${appendFootprintFilter(filter, 'd.start_date', 'd.car_id', statsParams)}
      GROUP BY c.id
    `;

    const [statsResult, tableReady] = await Promise.all([
      pool.query(statsQuery, statsParams),
      ensureFootprintTable(),
    ]);

    let totalDistance = 0;
    let totalDrives = 0;
    let totalDuration = 0;
    let totalEnergyWh = 0;
    let estPoints = 0;

    for (const row of statsResult.rows) {
      totalDistance += parseFloat(row.total_distance) || 0;
      totalDrives += parseInt(row.total_drives, 10) || 0;
      totalDuration += parseInt(row.total_duration, 10) || 0;
      totalEnergyWh += parseFloat(row.total_energy_wh) || 0;
      estPoints += parseFloat(row.est_points) || 0;
    }

    const averageEfficiency = totalDistance > 0 ? totalEnergyWh / totalDistance : 0;

    // 粗略层轨迹：按估算点数动态抽样，保证响应体积稳定
    const sampleEvery = sampleEveryFor(estPoints, tableReady ? FOOTPRINT_SAMPLE_EVERY : 1);
    const paths = tableReady
      ? await queryFootprintPaths(filter, sampleEvery)
      : await queryRawFootprintPaths(filter, sampleEvery);

    return NextResponse.json({
      statistics: {
        totalDistance,
        totalDrives,
        totalDuration,
        averageEfficiency,
      },
      paths,
      sampleEvery,
    });
  } catch (error) {
    console.error('获取足迹数据失败:', error);
    return NextResponse.json(
      { error: '获取足迹数据失败' },
      { status: 500 }
    );
  }
}
