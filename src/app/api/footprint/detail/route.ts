import { NextRequest, NextResponse } from 'next/server';
import { validateApiAuth } from '@/lib/apiAuth';
import { FootprintBBox, FootprintFilter, queryFootprintDetail } from '@/lib/footprint';

// zoom >= 15 时用轨迹表全密度，否则每 3 个点取 1 个
const DENSE_ZOOM = 15;
const SPARSE_SAMPLE_EVERY = 3;

export async function GET(request: NextRequest) {
  const authError = validateApiAuth(request);
  if (authError) {
    return authError;
  }

  const { searchParams } = new URL(request.url);
  const num = (key: string) => {
    const value = searchParams.get(key);
    if (value === null) return NaN;
    const parsed = Number(value);
    return isFinite(parsed) ? parsed : NaN;
  };

  const swLat = num('sw_lat');
  const swLng = num('sw_lng');
  const neLat = num('ne_lat');
  const neLng = num('ne_lng');
  const zoom = num('zoom');
  if ([swLat, swLng, neLat, neLng, zoom].some((v) => !isFinite(v))) {
    return NextResponse.json({ error: '视野参数无效' }, { status: 400 });
  }

  let carId: number | null = null;
  const carIdParam = searchParams.get('car_id');
  if (carIdParam) {
    carId = parseInt(carIdParam, 10);
    if (!isFinite(carId)) {
      return NextResponse.json({ error: 'car_id 无效' }, { status: 400 });
    }
  }

  const filter: FootprintFilter = {
    startDate: searchParams.get('start_date'),
    endDate: searchParams.get('end_date'),
    carId,
  };
  // 容错：不依赖调用方保证西南/东北顺序
  const bbox: FootprintBBox = {
    swLat: Math.min(swLat, neLat),
    neLat: Math.max(swLat, neLat),
    swLng: Math.min(swLng, neLng),
    neLng: Math.max(swLng, neLng),
  };

  try {
    const result = await queryFootprintDetail(
      filter,
      bbox,
      zoom >= DENSE_ZOOM ? 1 : SPARSE_SAMPLE_EVERY
    );
    return NextResponse.json(result);
  } catch (error) {
    console.error('获取细节轨迹失败:', error);
    return NextResponse.json({ error: '获取细节轨迹失败' }, { status: 500 });
  }
}
