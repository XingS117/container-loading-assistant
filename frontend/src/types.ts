export type Orientation = "LWH" | "LHW" | "WLH" | "WHL" | "HLW" | "HWL";
export type CargoKind = "carton" | "pallet";
export type OrientationMode = "upright" | "side" | "any";
export type SolutionProfile = "high_fill" | "stable" | "easy";
export type AIProvider = "deepseek" | "qwen" | "zhipu";

export interface AIModelConfig {
  provider: AIProvider;
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface ContainerSpec {
  id: string;
  name: string;
  inner_length_mm: number;
  inner_width_mm: number;
  inner_height_mm: number;
  door_width_mm: number;
  door_height_mm: number;
  max_payload_g: number;
  clearance_mm: number;
}

export interface CargoInput {
  id: string;
  sku: string;
  name: string;
  kind: CargoKind;
  length_cm: number;
  width_cm: number;
  height_cm: number;
  weight_kg: number | null;
  quantity: number;
  orientation_mode: OrientationMode;
  stackable: boolean;
  max_layers: number;
  max_top_load_kg: number;
  fragile: boolean;
  allow_carton_on_top?: boolean;
  must_load: boolean;
  unload_order: number;
}

export interface CargoPreset {
  id: string;
  label: string;
  kind: "组合" | "单品";
  group: string;
  containerHint: string;
  description: string;
  items: Array<Omit<CargoInput, "id">>;
}

export interface Placement {
  id: string;
  cargo_id: string;
  instance_index: number;
  x_mm: number;
  y_mm: number;
  z_mm: number;
  length_mm: number;
  width_mm: number;
  height_mm: number;
  rotation: Orientation;
  weight_g: number;
  step: number;
}

export interface SolutionMetrics {
  loaded_pieces: number;
  loaded_weight_g: number;
  volume_utilization_pct: number;
  weight_utilization_pct: number;
  center_of_gravity: { x_mm: number; y_mm: number; z_mm: number };
  length_imbalance_pct: number;
  width_imbalance_pct: number;
  weight_imbalance_pct: number;
  loading_steps: number;
  cargo_zones: number;
  floor_internal_gap_mm?: number;
  floor_largest_gap_mm?: number;
  floor_bbox_void_pct?: number;
  floor_largest_transverse_gap_mm?: number;
}

export interface Zone {
  step: number;
  cargo_id: string;
  x_mm: number;
  y_mm: number;
  length_mm: number;
  width_mm: number;
  piece_count: number;
}

export interface LayoutRegion {
  id: string;
  x_mm: number;
  y_mm: number;
  z_mm: number;
  length_mm: number;
  width_mm: number;
  area_m2: number;
  placement_ids: string[];
}

export interface LayoutDiagnostics {
  complete: boolean;
  floor_void_m2: number | null;
  upper_max_void_m2: number | null;
  large_void_count: number;
  large_void_area_m2: number;
  min_support_pct: number | null;
  upper_continuity_pct: number | null;
  upper_fragment_count: number;
  sku_switches: number;
  estimated_handling_distance_m: number;
  estimated_lift_distance_m?: number;
  elevated_pieces?: number;
  longitudinal_section_load_g?: number[];
  unload_sequence?: string[] | null;
  loading_sequence?: string[] | null;
  regions: LayoutRegion[];
}

export interface SolutionAssessment {
  status: 'heuristic' | 'budget_fallback' | 'manual_review';
  goal: string;
  diagnostics: LayoutDiagnostics;
  hard_constraints: string[];
  unmet_soft_goals: string[];
  tradeoffs: string[];
  deltas: Record<string, number | null>;
  limits: string;
}

export interface UnloadedCargoReason {
  cargo_id: string;
  sku: string;
  quantity: number;
  code: string;
  message: string;
  suggestion: string;
}

export interface PackingSolution {
  profile: SolutionProfile;
  name: string;
  placements: Placement[];
  loaded_counts: Record<string, number>;
  unloaded_counts: Record<string, number>;
  metrics: SolutionMetrics;
  zones: Zone[];
  pros: string[];
  cons: string[];
  warnings: string[];
  identical_to: SolutionProfile | null;
  assessment?: SolutionAssessment | null;
  unloaded_reasons?: UnloadedCargoReason[];
}

export interface AIStrategyStatus {
  status: "disabled" | "fallback" | "considered";
  applied: boolean;
  provider: string | null;
  model: string | null;
  message: string;
  sku_order: string[];
  orientations: Record<string, string>;
  row_groups: string[][];
  coordinate_candidates_applied?: SolutionProfile[];
  profiles?: Partial<Record<SolutionProfile, {
    sku_order?: string[];
    orientations?: Record<string, string>;
    row_groups?: string[][];
    zone_order?: string[];
    max_zones?: number;
  }>>;
}

export interface PackResponse {
  analytics_attempt_id?: string;
  analytics_input_id?: string;
  analytics_is_example?: boolean;
  request_id: string;
  solutions: PackingSolution[];
  recommended_profile?: SolutionProfile;
  recommendation_reason?: string | null;
  ai_strategy?: AIStrategyStatus;
}

export interface LayoutReviewResponse {
  diagnostics?: LayoutDiagnostics | null;
  unloaded_reasons?: UnloadedCargoReason[];
  placements?: Placement[];
  valid: boolean;
  errors: Array<{ code: string; message: string; placement_ids: string[] }>;
  metrics: SolutionMetrics | null;
  zones: Zone[];
}
