'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Alert, CircularProgress, IconButton } from '@mui/material';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit';
import { MapPoint, MapPath, MapViewport } from '@/types';

interface TiandituMapProps {
  /** 仅作为地图创建时的初始视野；之后由 paths 自动适配 */
  center?: MapPoint;
  zoom?: number;
  /** 主轨迹：变化时重建主轨迹层并自动适配视野 */
  paths?: MapPath[];
  /** 细节轨迹：变化时只重建细节层，不动主轨迹与视野 */
  detailPaths?: MapPath[];
  markers?: MapPoint[];
  height?: string | number;
  /** 外部数据加载中（显示半透明遮罩，地图保持挂载） */
  loading?: boolean;
  onMapReady?: (map: any) => void;
  /** 地图移动/缩放结束后回调当前视野 */
  onViewportChange?: (viewport: MapViewport) => void;
}

declare global {
  interface Window {
    T: any;
    TMAP_ANCHOR_TOP_RIGHT?: string;
    __tdtPromise?: Promise<any> | null;
  }
}

// 单例加载天地图 JSAPI 4.0（CGCS2000 坐标系，与 TeslaMate 的 WGS84 原始坐标兼容，无需偏移转换）
const loadTdtScript = (): Promise<any> => {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('SSR 环境'));
  }
  if (window.T) {
    return Promise.resolve(window.T);
  }
  if (window.__tdtPromise) {
    return window.__tdtPromise;
  }

  const key = process.env.NEXT_PUBLIC_TDT_KEY || '';
  if (!key) {
    // 用户还配置着 v2.x 的高德参数时，给出针对性迁移提示
    const amapLegacy =
      (process.env.NEXT_PUBLIC_AMAP_API_KEY || '').trim() !== '' ||
      (process.env.NEXT_PUBLIC_AMAP_SECURITY_KEY || '').trim() !== '';
    return Promise.reject(
      new Error(
        amapLegacy
          ? '检测到配置的仍是高德地图参数（NEXT_PUBLIC_AMAP_API_KEY / NEXT_PUBLIC_AMAP_SECURITY_KEY），v3.0 已改用天地图，请配置 NEXT_PUBLIC_TDT_KEY 后重启容器'
          : '缺少 NEXT_PUBLIC_TDT_KEY 配置'
      )
    );
  }

  window.__tdtPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `https://api.tianditu.gov.cn/api?v=4.0&tk=${key}`;
    script.async = true;
    script.onload = () => {
      if (window.T) {
        resolve(window.T);
      } else {
        window.__tdtPromise = null;
        reject(new Error('天地图脚本加载异常（请检查 Key 是否有效）'));
      }
    };
    script.onerror = () => {
      window.__tdtPromise = null;
      reject(new Error('网络错误，无法加载天地图脚本'));
    };
    document.head.appendChild(script);
  });
  return window.__tdtPromise;
};

const isValidPoint = (point: MapPoint): boolean =>
  typeof point?.lat === 'number' && typeof point?.lng === 'number' && isFinite(point.lat) && isFinite(point.lng);

// 默认值必须是稳定引用：组件每次渲染都生成新的 [] 会让依赖 paths/markers 的 effect 反复重跑，
// 进而 setViewport → moveend → 父组件 setState → 再渲染，形成无限循环
const EMPTY_PATHS: MapPath[] = [];
const EMPTY_MARKERS: MapPoint[] = [];

// 相邻点间距超过该值视为 GPS 跳变（正常采样点间距最多几公里）
const MAX_SEGMENT_GAP_KM = 50;
// 不超过 3 个点、且离最近的其他轨迹超过该距离的小段视为 GPS 坏点（正常行程各段彼此相连）
const ISOLATED_SEGMENT_KM = 200;
const ISOLATED_SEGMENT_MAX_POINTS = 3;

const approxDistanceKm = (a: MapPoint, b: MapPoint): number => {
  const meanLatRad = ((a.lat + b.lat) / 2) * (Math.PI / 180);
  return Math.hypot((b.lat - a.lat) * 111.32, (b.lng - a.lng) * 111.32 * Math.cos(meanLatRad));
};

/** 视野范围：真实 min/max，四周留 5% 边距 */
const paddedBounds = (points: MapPoint[]): { sw: MapPoint; ne: MapPoint } | null => {
  if (points.length === 0) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const padLat = Math.max((maxLat - minLat) * 0.05, 0.02);
  const padLng = Math.max((maxLng - minLng) * 0.05, 0.02);
  return {
    sw: { lat: minLat - padLat, lng: minLng - padLng },
    ne: { lat: maxLat + padLat, lng: maxLng + padLng },
  };
};

interface TrackSegment {
  points: MapPoint[];
  lngLats: any[];
  style: { color: string; weight: number; opacity: number };
}

/** 找出远离所有其他轨迹的小段（GPS 坏点），避免个别坏点把视野撑成全球 */
const findIsolatedSegments = (segments: TrackSegment[]): boolean[] => {
  // 只有一段时没有“其他轨迹”可比，不能判为孤立
  if (segments.length <= 1) return segments.map(() => false);
  const centroids = segments.map((s) => ({
    lat: s.points.reduce((sum, p) => sum + p.lat, 0) / s.points.length,
    lng: s.points.reduce((sum, p) => sum + p.lng, 0) / s.points.length,
  }));
  const thresholdSq = ISOLATED_SEGMENT_KM * ISOLATED_SEGMENT_KM;
  return segments.map((s, i) => {
    if (s.points.length > ISOLATED_SEGMENT_MAX_POINTS) return false;
    const c = centroids[i];
    const lngKm = 111.32 * Math.cos((c.lat * Math.PI) / 180);
    let minSq = Infinity;
    for (let j = 0; j < centroids.length; j++) {
      if (j === i) continue;
      const dx = (centroids[j].lng - c.lng) * lngKm;
      const dy = (centroids[j].lat - c.lat) * 111.32;
      const dSq = dx * dx + dy * dy;
      if (dSq < minSq) minSq = dSq;
    }
    return minSq > thresholdSq;
  });
};

const TiandituMap: React.FC<TiandituMapProps> = ({
  center = { lat: 39.916, lng: 116.397 },
  zoom = 12,
  paths = EMPTY_PATHS,
  detailPaths = EMPTY_PATHS,
  markers = EMPTY_MARKERS,
  height = 350,
  loading = false,
  onMapReady,
  onViewportChange,
}) => {
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<any>(null);
  const [ready, setReady] = useState(false);
  const [scriptLoading, setScriptLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // 地图只创建一次；数据与回调通过 ref 读取，避免父组件重渲染导致地图重建
  const initialViewRef = useRef({ center, zoom });
  const pathsRef = useRef(paths);
  const detailPathsRef = useRef(detailPaths);
  const markersRef = useRef(markers);
  const onMapReadyRef = useRef(onMapReady);
  const onViewportChangeRef = useRef(onViewportChange);
  // 自动适配视野时用到的点，供全屏切换后重新适配（不含细节轨迹）
  const fitLngLatsRef = useRef<any[]>([]);
  // 各层覆盖物分别持有，更新时只增删对应层。
  // 不能用 clearOverLays() 做增量更新：天地图内部会遍历历史上所有添加过的覆盖物，
  // 每次细节更新整图重建几千条折线会把渲染进程拖垮。
  const markerOverlaysRef = useRef<any[]>([]);
  const coarseOverlaysRef = useRef<any[]>([]);
  const detailOverlaysRef = useRef<any[]>([]);
  const coarseHiddenRef = useRef(false);
  pathsRef.current = paths;
  detailPathsRef.current = detailPaths;
  markersRef.current = markers;
  onMapReadyRef.current = onMapReady;
  onViewportChangeRef.current = onViewportChange;

  const removeOverlays = useCallback((list: any[]) => {
    const map = mapInstanceRef.current;
    if (map) {
      for (const overlay of list) {
        try {
          map.removeOverLay(overlay);
        } catch (err) {
          // 忽略移除失败
        }
      }
    }
    list.length = 0;
  }, []);

  const addOverlays = useCallback((overlays: any[]) => {
    const map = mapInstanceRef.current;
    if (!map) return;
    for (const overlay of overlays) {
      try {
        map.addOverLay(overlay);
      } catch (err) {
        console.warn('添加覆盖物失败:', err);
      }
    }
  }, []);

  // 从地图移除但保留引用，以便稍后重新加回（用于临时隐藏粗略层）
  const detachOverlays = useCallback((overlays: any[]) => {
    const map = mapInstanceRef.current;
    if (!map) return;
    for (const overlay of overlays) {
      try {
        map.removeOverLay(overlay);
      } catch (err) {
        // 忽略移除失败
      }
    }
  }, []);

  const buildPolylines = useCallback((T: any, list: MapPath[]): { overlays: any[]; fitBounds: { sw: MapPoint; ne: MapPoint } | null } => {
    const segments: TrackSegment[] = [];
    list.forEach((path) => {
      try {
        if (!path.points || path.points.length < 2) return;

        const style = {
          color: path.color || '#FF6B6B',
          weight: path.weight || 3,
          opacity: path.opacity ?? 0.8,
        };
        let segment: TrackSegment | null = null;
        let prev: MapPoint | null = null;
        // GPS 坏点会造成跨大陆的直线，相邻点距离过大时断开折线
        const flush = () => {
          if (segment && segment.points.length >= 2) {
            segments.push(segment);
          }
          segment = null;
        };
        for (const p of path.points) {
          if (!isValidPoint(p)) continue;
          if (prev && approxDistanceKm(prev, p) > MAX_SEGMENT_GAP_KM) {
            flush();
          }
          if (!segment) {
            segment = { points: [], lngLats: [], style };
          }
          segment.points.push(p);
          segment.lngLats.push(new T.LngLat(p.lng, p.lat));
          prev = p;
        }
        flush();
      } catch (err) {
        console.warn('创建路径失败:', err);
      }
    });

    const isolated = findIsolatedSegments(segments);
    const overlays: any[] = [];
    const fitPoints: MapPoint[] = [];
    segments.forEach((segment, i) => {
      if (isolated[i]) return;
      overlays.push(new T.Polyline(segment.lngLats, segment.style));
      for (const p of segment.points) {
        fitPoints.push(p);
      }
    });
    return { overlays, fitBounds: paddedBounds(fitPoints) };
  }, []);

  // 主轨迹 + 标记：仅在数据变化时重建该层，并自动适配视野
  useEffect(() => {
    if (!ready) return;
    const T = window.T;
    const map = mapInstanceRef.current;
    if (!T || !map) return;

    removeOverlays(markerOverlaysRef.current);
    removeOverlays(coarseOverlaysRef.current);

    const markerOverlays: any[] = [];
    markersRef.current.forEach((marker) => {
      try {
        if (!isValidPoint(marker)) return;
        markerOverlays.push(new T.Marker(new T.LngLat(marker.lng, marker.lat)));
      } catch (err) {
        console.warn('创建标记点失败:', err);
      }
    });

    const { overlays, fitBounds } = buildPolylines(T, pathsRef.current);
    markerOverlaysRef.current = markerOverlays;
    coarseOverlaysRef.current = overlays;
    addOverlays(markerOverlays);
    // 细节层正在显示时粗略层保持隐藏
    if (!coarseHiddenRef.current) {
      addOverlays(overlays);
    }

    const fitLngLats = fitBounds
      ? [new T.LngLat(fitBounds.sw.lng, fitBounds.sw.lat), new T.LngLat(fitBounds.ne.lng, fitBounds.ne.lat)]
      : [];
    fitLngLatsRef.current = fitLngLats;
    if (fitLngLats.length > 0) {
      try {
        map.setViewport(fitLngLats);
      } catch (err) {
        console.warn('调整视野失败:', err);
      }
    }
  }, [ready, paths, markers, removeOverlays, addOverlays, buildPolylines]);

  // 细节轨迹：只增删细节层，保持当前视野。
  // 有细节轨迹时隐藏粗略层（粗采样的长直线在放大后是干扰），细节为空时再恢复
  useEffect(() => {
    if (!ready) return;
    const T = window.T;
    if (!T) return;
    removeOverlays(detailOverlaysRef.current);
    const { overlays } = buildPolylines(T, detailPathsRef.current);
    detailOverlaysRef.current = overlays;
    addOverlays(overlays);

    const hideCoarse = overlays.length > 0;
    if (hideCoarse !== coarseHiddenRef.current) {
      coarseHiddenRef.current = hideCoarse;
      if (hideCoarse) {
        detachOverlays(coarseOverlaysRef.current);
      } else {
        addOverlays(coarseOverlaysRef.current);
      }
    }
  }, [ready, detailPaths, removeOverlays, addOverlays, detachOverlays, buildPolylines]);

  // 创建地图（只执行一次）
  useEffect(() => {
    let cancelled = false;
    let map: any = null;
    const listeners: Array<[string, () => void]> = [];

    const initMap = (T: any) => {
      if (cancelled || !mapRef.current || mapInstanceRef.current) return;

      const { center: safeCenter, zoom: safeZoom } = initialViewRef.current;
      map = new T.Map(mapRef.current);
      map.centerAndZoom(new T.LngLat(safeCenter.lng, safeCenter.lat), safeZoom);
      mapInstanceRef.current = map;

      // 控件：比例尺（左下）、缩放按钮（右上，避开左上角的全屏按钮）
      try {
        map.addControl(new T.Control.Scale());
      } catch (err) {
        console.warn('添加比例尺控件失败:', err);
      }

      try {
        const anchor = window.TMAP_ANCHOR_TOP_RIGHT || 'topRight';
        map.addControl(new T.Control.Zoom({ anchor }));
      } catch (err) {
        console.warn('添加缩放控件失败:', err);
      }

      // 视野变化 → 通知父组件按需加载细节轨迹
      const notifyViewport = () => {
        const callback = onViewportChangeRef.current;
        if (!callback) return;
        try {
          const bounds = map.getBounds();
          const sw = bounds.getSouthWest();
          const ne = bounds.getNorthEast();
          callback({
            swLat: sw.getLat(),
            swLng: sw.getLng(),
            neLat: ne.getLat(),
            neLng: ne.getLng(),
            zoom: map.getZoom(),
          });
        } catch (err) {
          console.warn('获取地图视野失败:', err);
        }
      };
      map.addEventListener('moveend', notifyViewport);
      map.addEventListener('zoomend', notifyViewport);
      listeners.push(['moveend', notifyViewport], ['zoomend', notifyViewport]);

      setScriptLoading(false);
      setError(null);
      setReady(true);
      onMapReadyRef.current?.(map);
    };

    loadTdtScript()
      .then((T) => {
        if (!cancelled) initMap(T);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('天地图加载失败:', err);
        setError(err instanceof Error ? err.message : '天地图加载失败');
        setScriptLoading(false);
      });

    return () => {
      cancelled = true;
      try {
        if (map) {
          listeners.forEach(([event, handler]) => {
            try {
              map.removeEventListener(event, handler);
            } catch (err) {
              // 忽略
            }
          });
          removeOverlays(markerOverlaysRef.current);
          removeOverlays(coarseOverlaysRef.current);
          removeOverlays(detailOverlaysRef.current);
          if (typeof map.destroy === 'function') {
            map.destroy();
          }
        }
        mapInstanceRef.current = null;
      } catch (err) {
        // 忽略清理错误
      }
    };
  }, [removeOverlays]);

  // 全屏切换后，等样式生效再让地图适配新视口尺寸
  useEffect(() => {
    if (!isFullscreen) return;
    const timer = setTimeout(() => {
      const map = mapInstanceRef.current;
      if (!map) return;
      try {
        if (typeof map.checkResize === 'function') {
          map.checkResize();
        }
        if (fitLngLatsRef.current.length > 0) {
          map.setViewport(fitLngLatsRef.current);
        }
      } catch (err) {
        console.warn('全屏切换后调整地图失败:', err);
      }
    }, 50);
    return () => clearTimeout(timer);
  }, [isFullscreen]);

  // 全屏时支持 ESC 退出，并锁定页面滚动
  useEffect(() => {
    if (!isFullscreen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [isFullscreen]);

  if (error) {
    return (
      <Box
        sx={{
          width: '100%',
          height: typeof height === 'number' ? `${height}px` : height,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Alert severity="error">{'天地图加载失败：' + error}</Alert>
      </Box>
    );
  }

  const showLoading = scriptLoading || loading;

  return (
    <Box
      sx={{
        width: '100%',
        height: typeof height === 'number' ? `${height}px` : height,
        position: 'relative',
        overflow: 'hidden',
        borderRadius: 2,
        ...(isFullscreen && {
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          width: '100vw',
          height: '100vh',
          '@supports (height: 100dvh)': {
            height: '100dvh',
          },
          zIndex: 1300,
          borderRadius: 0,
          backgroundColor: 'background.paper',
        }),
      }}
    >
      {showLoading && (
        <Box
          sx={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: 'rgba(255, 255, 255, 0.6)',
            zIndex: 1000,
            borderRadius: 2,
            pointerEvents: 'none',
          }}
        >
          <CircularProgress />
        </Box>
      )}
      <Box
        ref={mapRef}
        className="tdt-container"
        sx={{
          width: '100%',
          height: '100%',
          borderRadius: 2,
          overflow: 'hidden',
          ...(isFullscreen && {
            borderRadius: 0,
          }),
        }}
      />
      <IconButton
        onClick={() => setIsFullscreen((v) => !v)}
        aria-label={isFullscreen ? '退出全屏' : '全屏显示'}
        size="small"
        sx={{
          position: 'absolute',
          top: isFullscreen ? 'max(12px, env(safe-area-inset-top))' : 12,
          left: 12,
          zIndex: 1001,
          backgroundColor: 'rgba(255, 255, 255, 0.9)',
          boxShadow: '0 2px 6px rgba(0, 0, 0, 0.3)',
          '&:hover': {
            backgroundColor: 'rgba(255, 255, 255, 1)',
          },
        }}
      >
        {isFullscreen ? <FullscreenExitIcon /> : <FullscreenIcon />}
      </IconButton>
    </Box>
  );
};

export default TiandituMap;
