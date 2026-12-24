'use client';

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  Container,
  Typography,
  Box,
  Card,
  CardContent,
  Grid,
  Chip,
  Stack,
  CircularProgress,
  Alert,
  useTheme,
  useMediaQuery,
  Avatar
} from '@mui/material';
import { DirectionsCar, BatteryChargingFull, ElectricBolt, Schedule, TrendingUp, LocationOn } from '@mui/icons-material';
import TiandituMap from '@/components/TiandituMap';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import TimeFilter from '@/components/TimeFilter';

// 配置dayjs
dayjs.locale('zh-cn');

import { Statistics, FootprintPaths, MapPath, MapPoint, MapViewport, TimeFilter as TimeFilterType } from '@/types';
import {
  formatDistance,
  formatDuration,
  getRandomColor,
  timeFilterOptions,
  getDateRange,
  formatEnergyConsumption,
} from '@/utils';
import { getStoredTimeFilter, saveTimeFilter, getDefaultTimeFilter } from '@/utils/timeFilterMemory';
import apiClient from '@/lib/apiClient';
import { useVehicle } from '@/lib/VehicleProvider';

// 地图放大到该级别及以上时，按视野加载细节轨迹
const DETAIL_MIN_ZOOM = 13;
// 该级别及以上用全密度细节轨迹
const DETAIL_DENSE_ZOOM = 15;
const DETAIL_SPARSE_SAMPLE_EVERY = 3;
const DETAIL_DEBOUNCE_MS = 300;

interface LoadedFilter {
  startDate: string | null;
  endDate: string | null;
  carId: number | null;
}

interface BBox {
  swLat: number;
  swLng: number;
  neLat: number;
  neLng: number;
}

interface DetailCacheEntry {
  bbox: BBox;
  sampleEvery: number;
  paths: FootprintPaths;
}

const containsBBox = (outer: BBox, inner: BBox): boolean =>
  outer.swLat <= inner.swLat && outer.swLng <= inner.swLng && outer.neLat >= inner.neLat && outer.neLng >= inner.neLng;

// 后端轨迹 [lat, lng] → 地图路径；颜色只取一次，避免每次渲染变化
const toMapPaths = (paths: FootprintPaths, color: string): MapPath[] =>
  paths.map((points) => ({
    points: points.map(([lat, lng]) => ({ lat, lng })),
    color,
    weight: 3,
    opacity: 0.7,
  }));

const FootprintPage: React.FC = () => {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));
  const { selectedCarId } = useVehicle();
  
  const [statistics, setStatistics] = useState<Statistics | null>(null);
  const [paths, setPaths] = useState<FootprintPaths>([]);
  const [detailPaths, setDetailPaths] = useState<FootprintPaths>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [color] = useState(() => getRandomColor());
  const [viewport, setViewport] = useState<MapViewport | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  // 当前已加载足迹对应的查询条件，细节轨迹请求复用
  const loadedFilterRef = useRef<LoadedFilter | null>(null);
  // 已加载过的视野缓存，平移回已加载区域时不再请求
  const detailCacheRef = useRef<DetailCacheEntry[]>([]);
  
  // 时间过滤状态 - 使用默认值初始化，避免hydration错误
  const [selectedFilter, setSelectedFilter] = useState<TimeFilterType>(() => 
    getDefaultTimeFilter()
  );
  const [useCurrentTime, setUseCurrentTime] = useState(true);
  const [customStartDate, setCustomStartDate] = useState<dayjs.Dayjs | null>(null);
  const [customEndDate, setCustomEndDate] = useState<dayjs.Dayjs | null>(null);
  const [customStartTime, setCustomStartTime] = useState<dayjs.Dayjs | null>(null);
  const [customEndTime, setCustomEndTime] = useState<dayjs.Dayjs | null>(null);
  const [isInitialized, setIsInitialized] = useState(false);

  const fetchFootprintData = async () => {
    // 取消上一次未完成的请求，避免筛选条件快速切换时的竞态
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      setLoading(true);
      setError(null);

      // 获取时间范围
      let startDate: string | null = null;
      let endDate: string | null = null;
      
      if (selectedFilter.value === 'custom') {
        if (customStartDate && customEndDate) {
          // 将dayjs对象转换为原生Date，确保UTC时间格式
          const startDateTime = customStartTime 
            ? new Date(customStartDate.year(), customStartDate.month(), customStartDate.date(), 
                      customStartTime.hour(), customStartTime.minute())
            : new Date(customStartDate.year(), customStartDate.month(), customStartDate.date(), 0, 0, 0);
          const endDateTime = customEndTime
            ? new Date(customEndDate.year(), customEndDate.month(), customEndDate.date(), 
                      customEndTime.hour(), customEndTime.minute())
            : new Date(customEndDate.year(), customEndDate.month(), customEndDate.date(), 23, 59, 59);
          
          // 转换为UTC时间戳，与TeslaMate数据库格式一致
          startDate = new Date(startDateTime.getTime() - (startDateTime.getTimezoneOffset() * 60000)).toISOString();
          endDate = new Date(endDateTime.getTime() - (endDateTime.getTimezoneOffset() * 60000)).toISOString();
        }
      } else if (selectedFilter.value !== 'all') {
        const range = getDateRange(selectedFilter);
        if (useCurrentTime && selectedFilter.value !== 'all') {
          startDate = range.startDate;
          endDate = new Date().toISOString();
        } else {
          startDate = range.startDate;
          endDate = range.endDate;
        }
      }

      let url = '/api/footprint';
      const params = new URLSearchParams();
      
      if (startDate) {
        params.append('start_date', startDate);
      }
      if (endDate) {
        params.append('end_date', endDate);
      }
      if (selectedCarId !== null) {
        params.append('car_id', String(selectedCarId));
      }
      
      if (params.toString()) {
        url += `?${params}`;
      }

      const response = await apiClient.get(url, undefined, controller.signal);
      if (!response.ok) {
        throw new Error(`请求失败 (${response.status})`);
      }
      const data = await response.json();

      loadedFilterRef.current = { startDate, endDate, carId: selectedCarId };
      detailCacheRef.current = [];
      setDetailPaths([]);
      setStatistics(data.statistics);
      setPaths(data.paths ?? []);
    } catch (err) {
      // 被新请求取代时静默忽略
      if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
      setError(err instanceof Error ? err.message : '未知错误');
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  };

  // 在组件挂载后加载存储的时间过滤选项
  useEffect(() => {
    const storedFilter = getStoredTimeFilter();
    setSelectedFilter(storedFilter);
    setIsInitialized(true);
  }, []);

  // 当过滤条件变化时重新获取数据
  useEffect(() => {
    if (isInitialized) {
      fetchFootprintData();
    }
  }, [isInitialized, selectedFilter, useCurrentTime, customStartDate, customEndDate, customStartTime, customEndTime, selectedCarId]);

  

  const handleFilterChange = (filter: TimeFilterType) => {
    setSelectedFilter(filter);
    // 保存用户选择到共用的本地存储
    saveTimeFilter(filter);
  };

  // 地图数据用 useMemo 保持引用稳定，避免父组件重绘时触发地图重绘
  const mapPaths = useMemo<MapPath[]>(() => toMapPaths(paths, color), [paths, color]);
  const detailMapPaths = useMemo<MapPath[]>(() => toMapPaths(detailPaths, color), [detailPaths, color]);

  // 初始视野中心（地图创建后会按轨迹自动适配）
  const mapCenter = useMemo<MapPoint>(() => {
    let latSum = 0;
    let lngSum = 0;
    let count = 0;
    for (const path of paths) {
      for (const [lat, lng] of path) {
        latSum += lat;
        lngSum += lng;
        count++;
      }
    }
    return count > 0 ? { lat: latSum / count, lng: lngSum / count } : { lat: 39.916, lng: 116.397 };
  }, [paths]);

  const handleViewportChange = useCallback((next: MapViewport) => setViewport(next), []);

  // 放大到一定级别后，按当前视野加载细节轨迹（防抖 + 缓存 + 取消旧请求）
  useEffect(() => {
    const filter = loadedFilterRef.current;
    if (!viewport || !filter) return;
    // 缩回概览级别时清掉细节轨迹，让粗略层重新显示
    if (viewport.zoom < DETAIL_MIN_ZOOM) {
      setDetailPaths((prev) => (prev.length ? [] : prev));
      return;
    }

    const requestBBox: BBox = {
      swLat: viewport.swLat,
      swLng: viewport.swLng,
      neLat: viewport.neLat,
      neLng: viewport.neLng,
    };
    const sampleEvery = viewport.zoom >= DETAIL_DENSE_ZOOM ? 1 : DETAIL_SPARSE_SAMPLE_EVERY;

    const cached = detailCacheRef.current.find(
      (entry) => entry.sampleEvery <= sampleEvery && containsBBox(entry.bbox, requestBBox)
    );
    if (cached) {
      setDetailPaths(cached.paths);
      return;
    }

    const timer = setTimeout(async () => {
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;

      const params = new URLSearchParams({
        sw_lat: viewport.swLat.toFixed(6),
        sw_lng: viewport.swLng.toFixed(6),
        ne_lat: viewport.neLat.toFixed(6),
        ne_lng: viewport.neLng.toFixed(6),
        zoom: String(Math.round(viewport.zoom)),
      });
      if (filter.startDate) params.set('start_date', filter.startDate);
      if (filter.endDate) params.set('end_date', filter.endDate);
      if (filter.carId !== null) params.set('car_id', String(filter.carId));

      try {
        const response = await apiClient.get(`/api/footprint/detail?${params}`, undefined, controller.signal);
        if (!response.ok) return;
        const data = await response.json();
        detailCacheRef.current.push({ bbox: requestBBox, sampleEvery, paths: data.paths ?? [] });
        setDetailPaths(data.paths ?? []);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          console.warn('加载细节轨迹失败:', err);
        }
      }
    }, DETAIL_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [viewport]);

  return (
    <Container maxWidth="md" sx={{ py: { xs: 2, sm: 3 } }}>
        <Box display="flex" alignItems="center" gap={2} sx={{ mb: { xs: 2, sm: 3 } }}>
          <Avatar
            sx={{
              bgcolor: 'primary.main',
              width: { xs: 40, sm: 48 },
              height: { xs: 40, sm: 48 },
            }}
          >
            <LocationOn sx={{ fontSize: { xs: 20, sm: 24 } }} />
          </Avatar>
          <Box>
            <Typography 
              variant="h4" 
              component="h1" 
              sx={{ 
                fontWeight: 600, 
                color: 'primary.main',
                fontSize: { xs: '1.75rem', sm: '2.125rem' },
                lineHeight: 1.2,
              }}
            >
              行程足迹
            </Typography>
            <Typography 
              variant="body2" 
              color="text.secondary" 
              sx={{ 
                mt: 0.5,
                fontSize: { xs: '0.75rem', sm: '0.875rem' },
              }}
            >
              查看Tesla的行程轨迹和统计数据
            </Typography>
          </Box>
        </Box>

        {/* 时间过滤器 */}
        <TimeFilter
          selectedFilter={selectedFilter}
          customStartDate={customStartDate}
          customEndDate={customEndDate}
          customStartTime={customStartTime}
          customEndTime={customEndTime}
          onFilterChange={handleFilterChange}
          onCustomStartDateChange={setCustomStartDate}
          onCustomEndDateChange={setCustomEndDate}
          onCustomStartTimeChange={setCustomStartTime}
          onCustomEndTimeChange={setCustomEndTime}
          loading={loading}
        />

        {error && (
          <Alert 
            severity="error" 
            sx={{ 
              mb: { xs: 2, sm: 3 },
              borderRadius: 2,
              fontSize: { xs: '0.875rem', sm: '1rem' },
            }}
          >
            {error}
          </Alert>
        )}

        <Grid container spacing={{ xs: 2, sm: 3 }}>
          {/* 统计数据 */}
          <Grid size={{ xs: 12, lg: 4 }}>
            <Stack spacing={{ xs: 2, sm: 3 }}>
              {statistics && (
                <>
                  <Card
                    sx={{
                      borderRadius: 3,
                      boxShadow: '0 4px 20px rgba(0,0,0,0.1)',
                      background: 'linear-gradient(135deg, #ffffff 0%, #f8f9fa 100%)',
                      border: '1px solid rgba(0,0,0,0.05)',
                    }}
                  >
                    <CardContent sx={{ p: { xs: 2, sm: 3 } }}>
                      <Typography 
                        variant="h6" 
                        gutterBottom 
                        sx={{ 
                          fontWeight: 600,
                          fontSize: { xs: '1.1rem', sm: '1.25rem' },
                          mb: { xs: 1.5, sm: 2 },
                        }}
                      >
                        行程统计
                      </Typography>
                      
                      <Grid container spacing={{ xs: 1.5, sm: 2 }}>
                        <Grid size={6}>
                          <Box 
                            textAlign="center"
                            sx={{
                              p: { xs: 1, sm: 1.5 },
                              borderRadius: 2,
                              bgcolor: 'rgba(25, 118, 210, 0.05)',
                              border: '1px solid rgba(25, 118, 210, 0.1)',
                            }}
                          >
                            <DirectionsCar 
                              color="primary" 
                              sx={{ 
                                fontSize: { xs: 24, sm: 32 }, 
                                mb: { xs: 0.5, sm: 1 } 
                              }} 
                            />
                            <Typography 
                              variant="body2" 
                              color="text.secondary"
                              sx={{ fontSize: { xs: '0.7rem', sm: '0.875rem' } }}
                            >
                              总里程
                            </Typography>
                            <Typography 
                              variant="h6" 
                              sx={{ 
                                fontWeight: 600,
                                fontSize: { xs: '0.9rem', sm: '1.25rem' },
                              }}
                            >
                              {formatDistance(statistics.totalDistance)}
                            </Typography>
                          </Box>
                        </Grid>

                        <Grid size={6}>
                          <Box 
                            textAlign="center"
                            sx={{
                              p: { xs: 1, sm: 1.5 },
                              borderRadius: 2,
                              bgcolor: 'rgba(76, 175, 80, 0.05)',
                              border: '1px solid rgba(76, 175, 80, 0.1)',
                            }}
                          >
                            <TrendingUp 
                              color="success" 
                              sx={{ 
                                fontSize: { xs: 24, sm: 32 }, 
                                mb: { xs: 0.5, sm: 1 } 
                              }} 
                            />
                            <Typography 
                              variant="body2" 
                              color="text.secondary"
                              sx={{ fontSize: { xs: '0.7rem', sm: '0.875rem' } }}
                            >
                              行程次数
                            </Typography>
                            <Typography 
                              variant="h6" 
                              sx={{ 
                                fontWeight: 600,
                                fontSize: { xs: '0.9rem', sm: '1.25rem' },
                              }}
                            >
                              {statistics.totalDrives}
                            </Typography>
                          </Box>
                        </Grid>

                        <Grid size={6}>
                          <Box 
                            textAlign="center"
                            sx={{
                              p: { xs: 1, sm: 1.5 },
                              borderRadius: 2,
                              bgcolor: 'rgba(255, 152, 0, 0.05)',
                              border: '1px solid rgba(255, 152, 0, 0.1)',
                            }}
                          >
                            <Schedule 
                              color="warning" 
                              sx={{ 
                                fontSize: { xs: 24, sm: 32 }, 
                                mb: { xs: 0.5, sm: 1 } 
                              }} 
                            />
                            <Typography 
                              variant="body2" 
                              color="text.secondary"
                              sx={{ fontSize: { xs: '0.7rem', sm: '0.875rem' } }}
                            >
                              总时长
                            </Typography>
                            <Typography 
                              variant="h6" 
                              sx={{ 
                                fontWeight: 600,
                                fontSize: { xs: '0.9rem', sm: '1.25rem' },
                              }}
                            >
                              {formatDuration(statistics.totalDuration)}
                            </Typography>
                          </Box>
                        </Grid>

                        <Grid size={6}>
                          <Box 
                            textAlign="center"
                            sx={{
                              p: { xs: 1, sm: 1.5 },
                              borderRadius: 2,
                              bgcolor: 'rgba(2, 136, 209, 0.05)',
                              border: '1px solid rgba(2, 136, 209, 0.1)',
                            }}
                          >
                            <BatteryChargingFull 
                              color="info" 
                              sx={{ 
                                fontSize: { xs: 24, sm: 32 }, 
                                mb: { xs: 0.5, sm: 1 } 
                              }} 
                            />
                            <Typography 
                              variant="body2" 
                              color="text.secondary"
                              sx={{ fontSize: { xs: '0.7rem', sm: '0.875rem' } }}
                            >
                              平均能耗
                            </Typography>
                            <Typography 
                              variant="h6" 
                              sx={{ 
                                fontWeight: 600,
                                fontSize: { xs: '0.9rem', sm: '1.25rem' },
                              }}
                            >
                              {formatEnergyConsumption(statistics.averageEfficiency)}
                            </Typography>
                          </Box>
                        </Grid>
                      </Grid>
                    </CardContent>
                  </Card>




                </>
              )}
            </Stack>
          </Grid>

          {/* 地图区域 */}
          <Grid size={{ xs: 12, lg: 8 }}>
            <Card 
              sx={{ 
                height: { xs: '400px', sm: '500px', md: '600px' },
                borderRadius: 3,
                boxShadow: '0 4px 20px rgba(0,0,0,0.1)',
                overflow: 'hidden',
              }}
            >
              <CardContent sx={{ 
                height: '100%', 
                p: 0,
                '&:last-child': {
                  paddingBottom: 0
                }
              }}>
                <TiandituMap
                  center={mapCenter}
                  zoom={isMobile ? 9 : 10}
                  paths={mapPaths}
                  detailPaths={detailMapPaths}
                  loading={loading}
                  onViewportChange={handleViewportChange}
                  height="100%"
                />
              </CardContent>
            </Card>
          </Grid>
        </Grid>
      </Container>
    );
};

export default FootprintPage;