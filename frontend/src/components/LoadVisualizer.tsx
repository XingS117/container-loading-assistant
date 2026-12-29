import { Box, DoorOpen, Layers3, Pause, Play, RectangleHorizontal, ScanLine, Weight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";

import type { CargoInput, ContainerSpec, PackingSolution, Placement, Zone, LayoutRegion } from "../types";

type ViewMode = "3d" | "top" | "side" | "door" | "layers" | "weight";
const VIEW_LABELS: Record<ViewMode, string> = { '3d': '3D', top: '俯视', side: '侧视', door: '柜门', layers: '分层', weight: '重量热力' };

interface Props {
  focusedRegion?: LayoutRegion | null;
  container: ContainerSpec;
  solution: PackingSolution;
  cargoItems: CargoInput[];
  selectedCargoId?: string | null;
  onSelectCargo?: (cargoId: string | null) => void;
  onSnapshot?: (dataUrl: string) => void;
  lockedCargoIds?: Set<string>;
  lockedPlacementIds?: Set<string>;
  onToggleLockCargo?: (cargoId: string) => void;
  onRotateCargo?: (cargoId: string) => void;
  onSwapCargo?: (cargoId: string) => void;
  swapSourceCargoId?: string | null;
  onMovePlacement?: (placementId: string, x_mm: number, y_mm: number, z_mm?: number) => void;
  selectedPlacementId?: string | null;
  onSelectPlacement?: (id: string | null) => void;
  editing?: boolean;
  hideLegend?: boolean;
  invalidPlacementIds?: string[];
  previewMove?: (id: string, x: number, y: number) => Placement | null;
}

const PALETTE = ["#0b8f79", "#df8b2f", "#3375b8", "#c6534d", "#6d6eb5", "#568b48", "#b15888", "#4b8996", "#9c6a3c", "#78818c"];

export function cargoColorMap(cargoItems: CargoInput[]): Record<string, string> {
  return Object.fromEntries(cargoItems.map((cargo, index) => [cargo.id, PALETTE[index % PALETTE.length]]));
}

interface MeshGroup {
  placements: Placement[];
  mesh: THREE.InstancedMesh;
  outline: THREE.InstancedMesh;
  matrices: THREE.Matrix4[];
}

function ThreeScene({ container, placements, visibleStep, colors, selectedCargoId, onSelectCargo, onSnapshot, onUnavailable, selectedPlacementId, onSelectPlacement, onMovePlacement, editing, lockedCargoIds, lockedPlacementIds, invalidPlacementIds, previewMove }: {
  container: ContainerSpec;
  placements: Placement[];
  visibleStep: number;
  colors: Record<string, string>;
  selectedCargoId?: string | null;
  onSelectCargo?: (cargoId: string | null) => void;
  onSnapshot?: (dataUrl: string) => void;
  onUnavailable?: () => void;
  selectedPlacementId?: string | null;
  onSelectPlacement?: (id: string | null) => void;
  onMovePlacement?: Props["onMovePlacement"];
  editing?: boolean;
  lockedCargoIds?: Set<string>;
  lockedPlacementIds?: Set<string>;
  invalidPlacementIds?: string[];
  previewMove?: Props['previewMove'];
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const groupsRef = useRef<MeshGroup[]>([]);
  const rendererRef = useRef<{ renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera } | null>(null);
  const onSelectRef = useRef(onSelectCargo);
  const onSnapshotRef = useRef(onSnapshot);
  const onUnavailableRef = useRef(onUnavailable);
  const editRef = useRef({ selectedPlacementId, onSelectPlacement, onMovePlacement, editing, lockedCargoIds, lockedPlacementIds, invalidPlacementIds, previewMove });
  editRef.current = { selectedPlacementId, onSelectPlacement, onMovePlacement, editing, lockedCargoIds, lockedPlacementIds, invalidPlacementIds, previewMove };
  const transformRef = useRef<{ control: TransformControls; proxy: THREE.Mesh; scale: number } | null>(null);
  const viewRef = useRef<{ position: THREE.Vector3; target: THREE.Vector3 } | null>(null);

  useEffect(() => { onSelectRef.current = onSelectCargo; }, [onSelectCargo]);
  useEffect(() => { onSnapshotRef.current = onSnapshot; }, [onSnapshot]);
  useEffect(() => { onUnavailableRef.current = onUnavailable; }, [onUnavailable]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (typeof window.WebGLRenderingContext === "undefined" && typeof window.WebGL2RenderingContext === "undefined") {
      onUnavailableRef.current?.();
      return;
    }

    const width = Math.max(host.clientWidth, 320);
    const height = Math.max(host.clientHeight, 320);
    const maxDimension = Math.max(container.inner_length_mm, container.inner_width_mm, container.inner_height_mm);
    const scale = 10 / maxDimension;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#e9eeea");
    scene.fog = new THREE.Fog("#e9eeea", 15, 34);

    const camera = new THREE.PerspectiveCamera(37, width / height, 0.01, 100);
    camera.setViewOffset(width, height, 0, height * 0.07, width, height);
    camera.position.set(12.5, 8.2, 10.8);
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    } catch {
      onUnavailableRef.current?.();
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.domElement.dataset.layoutCanvas = "true";
    renderer.domElement.setAttribute("aria-label", "三维装柜布局图");
    host.appendChild(renderer.domElement);
    const handleContextLost = (event: Event) => {
      event.preventDefault();
      onUnavailableRef.current?.();
    };
    renderer.domElement.addEventListener("webglcontextlost", handleContextLost);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.target.set(0, 0, 0);
    controls.minDistance = 4;
    controls.maxDistance = 32;
    if (viewRef.current) { camera.position.copy(viewRef.current.position); controls.target.copy(viewRef.current.target); }
    let viewChanged = Boolean(viewRef.current);
    controls.addEventListener('start', () => { viewChanged = true; });
    const fitContainer = (force = false) => {
      if (viewChanged && !force) return;
      camera.lookAt(controls.target);
      const inverseRotation = camera.quaternion.clone().invert();
      const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const tanH = tanV * camera.aspect;
      let distance = 4;
      for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
        const corner = new THREE.Vector3(x * container.inner_length_mm * scale / 2, y * container.inner_height_mm * scale / 2, z * container.inner_width_mm * scale / 2).sub(controls.target).applyQuaternion(inverseRotation);
        distance = Math.max(distance, corner.z + Math.max(Math.abs(corner.x) / tanH, Math.abs(corner.y) / tanV) * 1.25);
      }
      camera.position.sub(controls.target).normalize().multiplyScalar(distance).add(controls.target);
      controls.update();
    };
    fitContainer();

    const proxy = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xe8aa3b, transparent: true, opacity: 0.5, wireframe: true, depthTest: false }));
    proxy.visible = false;
    scene.add(proxy);
    const transform = new TransformControls(camera, renderer.domElement);
    transform.setMode("translate");
    transform.showY = false;
    transform.setTranslationSnap(10 * scale);
    scene.add(transform.getHelper());
    transformRef.current = { control: transform, proxy, scale };
    let start: THREE.Vector3 | null = null;
    transform.addEventListener("objectChange", () => {
      const item = placements.find(p => p.id === editRef.current.selectedPlacementId);
      if (!item || !start) return;
      const candidate = editRef.current.previewMove?.(item.id,
        proxy.position.x / scale + container.inner_length_mm / 2 - item.length_mm / 2,
        proxy.position.z / scale + container.inner_width_mm / 2 - item.width_mm / 2);
      if (candidate) proxy.position.set(
        (candidate.x_mm + item.length_mm / 2 - container.inner_length_mm / 2) * scale,
        (candidate.z_mm + item.height_mm / 2 - container.inner_height_mm / 2) * scale,
        (candidate.y_mm + item.width_mm / 2 - container.inner_width_mm / 2) * scale);
      else {
        const c = container.clearance_mm ?? 0;
        proxy.position.x = Math.max((c + item.length_mm / 2 - container.inner_length_mm / 2) * scale, Math.min((container.inner_length_mm / 2 - c - item.length_mm / 2) * scale, proxy.position.x));
        proxy.position.z = Math.max((c + item.width_mm / 2 - container.inner_width_mm / 2) * scale, Math.min((container.inner_width_mm / 2 - c - item.width_mm / 2) * scale, proxy.position.z));
        proxy.position.y = start.y;
      }
      (proxy.material as THREE.MeshBasicMaterial).color.set(candidate ? 0xe8aa3b : 0xdc463d);
    });
    transform.addEventListener("mouseDown", () => { start = proxy.position.clone(); });
    transform.addEventListener("dragging-changed", event => { controls.enabled = !event.value; });
    transform.addEventListener("mouseUp", () => {
      const item = placements.find(p => p.id === editRef.current.selectedPlacementId);
      if (item && start && start.distanceTo(proxy.position) > 0.0001) {
        editRef.current.onMovePlacement?.(item.id,
          Math.round(proxy.position.x / scale + container.inner_length_mm / 2 - item.length_mm / 2),
          Math.round(proxy.position.z / scale + container.inner_width_mm / 2 - item.width_mm / 2));
      }
      if (start) proxy.position.copy(start);
      (proxy.material as THREE.MeshBasicMaterial).color.set(0xe8aa3b);
      start = null;
    });
    let directDrag: { item: Placement; origin: THREE.Vector3; plane: THREE.Plane; pointerId: number; x: number; y: number; moved: boolean } | null = null;
    const cancelDrag = () => {
      if (directDrag && renderer.domElement.hasPointerCapture(directDrag.pointerId)) renderer.domElement.releasePointerCapture(directDrag.pointerId);
      directDrag = null; transform.enabled = true;
      if (start) proxy.position.copy(start); start = null; transform.reset(); controls.enabled = true;
      (proxy.material as THREE.MeshBasicMaterial).color.set(0xe8aa3b);
    };
    const escapeDrag = (event: KeyboardEvent) => { if (event.key === "Escape") cancelDrag(); };
    renderer.domElement.addEventListener("pointercancel", cancelDrag);
    window.addEventListener("keydown", escapeDrag);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x7c8981, 2.4));
    const light = new THREE.DirectionalLight(0xffffff, 2.7);
    light.position.set(7, 12, 8);
    light.castShadow = true;
    scene.add(light);

    const containerGeometry = new THREE.BoxGeometry(
      container.inner_length_mm * scale,
      container.inner_height_mm * scale,
      container.inner_width_mm * scale,
    );
    const containerEdges = new THREE.LineSegments(
      new THREE.EdgesGeometry(containerGeometry),
      new THREE.LineBasicMaterial({ color: 0x58645e, transparent: true, opacity: 0.68 }),
    );
    scene.add(containerEdges);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(container.inner_length_mm * scale, container.inner_width_mm * scale),
      new THREE.MeshStandardMaterial({ color: 0xdde3de, roughness: 1 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -container.inner_height_mm * scale / 2 - 0.005;
    floor.receiveShadow = true;
    scene.add(floor);

    const cargoMeshes: THREE.InstancedMesh[] = [];
    const grouped = new Map<string, Placement[]>();
    placements.forEach((placement) => {
      const group = grouped.get(placement.cargo_id) ?? [];
      group.push(placement);
      grouped.set(placement.cargo_id, group);
    });
    grouped.forEach((cargoPlacements, cargoId) => {
      const geometry = new THREE.BoxGeometry(1, 1, 1);
      const color = colors[cargoId] ?? "#7b8680";
      const material = new THREE.MeshStandardMaterial({
        color,
        roughness: 0.72,
        metalness: 0.02,
        transparent: false,
        opacity: 0.92,
      });
      const mesh = new THREE.InstancedMesh(geometry, material, cargoPlacements.length);
      const outline = new THREE.InstancedMesh(
        geometry,
        new THREE.MeshBasicMaterial({ color: 0x18312a, wireframe: true, transparent: true, opacity: 0.32 }),
        cargoPlacements.length,
      );
      const matrix = new THREE.Matrix4();
      const position = new THREE.Vector3();
      const size = new THREE.Vector3();
      const quaternion = new THREE.Quaternion();
      const matrices: THREE.Matrix4[] = [];
      cargoPlacements.forEach((placement, index) => {
        position.set(
          (placement.x_mm + placement.length_mm / 2 - container.inner_length_mm / 2) * scale,
          (placement.z_mm + placement.height_mm / 2 - container.inner_height_mm / 2) * scale,
          (placement.y_mm + placement.width_mm / 2 - container.inner_width_mm / 2) * scale,
        );
        size.set(
          placement.length_mm * scale * 0.992,
          placement.height_mm * scale * 0.992,
          placement.width_mm * scale * 0.992,
        );
        matrix.compose(position, quaternion, size);
        mesh.setMatrixAt(index, matrix);
        outline.setMatrixAt(index, matrix);
        matrices.push(matrix.clone());
      });
      mesh.instanceMatrix.needsUpdate = true;
      outline.instanceMatrix.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.cargoId = cargoId;
      scene.add(mesh);
      scene.add(outline);
      cargoMeshes.push(mesh);
      groupsRef.current.push({ placements: cargoPlacements, mesh, outline, matrices });
    });

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const handlePointer = (event: PointerEvent) => {
      if (transform.axis || transform.dragging) return;
      const bounds = renderer.domElement.getBoundingClientRect();
      pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
      pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const hit = raycaster.intersectObjects(cargoMeshes)[0];
      if (editRef.current.onSelectPlacement) {
        const group = groupsRef.current.find(g => g.mesh === hit?.object);
        editRef.current.onSelectPlacement(group && hit.instanceId !== undefined ? group.placements[hit.instanceId]?.id ?? null : null);
      } else onSelectRef.current?.(hit ? String(hit.object.userData.cargoId) : null);
    };
    renderer.domElement.addEventListener("pointerdown", handlePointer);

    const locatePointer = (event: PointerEvent) => {
      const bounds = renderer.domElement.getBoundingClientRect();
      pointer.set((event.clientX - bounds.left) / bounds.width * 2 - 1, -(event.clientY - bounds.top) / bounds.height * 2 + 1);
      raycaster.setFromCamera(pointer, camera);
    };
    const directDown = (event: PointerEvent) => {
      if (event.button !== 0 || !editRef.current.editing || transform.axis || transform.dragging) return;
      locatePointer(event);
      const hit = raycaster.intersectObjects(cargoMeshes)[0];
      const group = groupsRef.current.find(g => g.mesh === hit?.object);
      const item = group && hit.instanceId !== undefined ? group.placements[hit.instanceId] : undefined;
      if (!item || editRef.current.lockedCargoIds?.has(item.cargo_id) || editRef.current.lockedPlacementIds?.has(item.id)) return;
      event.stopImmediatePropagation();
      editRef.current.onSelectPlacement?.(item.id);
      directDrag = { item, origin: hit.point.clone(), plane: new THREE.Plane(new THREE.Vector3(0, 1, 0), -hit.point.y),
        pointerId: event.pointerId, x: item.x_mm, y: item.y_mm, moved: false };
      start = new THREE.Vector3((item.x_mm + item.length_mm / 2 - container.inner_length_mm / 2) * scale,
        (item.z_mm + item.height_mm / 2 - container.inner_height_mm / 2) * scale,
        (item.y_mm + item.width_mm / 2 - container.inner_width_mm / 2) * scale);
      controls.enabled = false; transform.enabled = false;
      renderer.domElement.setPointerCapture(event.pointerId);
    };
    const directMove = (event: PointerEvent) => {
      if (!directDrag) return;
      event.stopImmediatePropagation();
      locatePointer(event);
      const point = raycaster.ray.intersectPlane(directDrag.plane, new THREE.Vector3());
      if (!point) return;
      const { item, origin } = directDrag;
      const c = container.clearance_mm ?? 0;
      const x = Math.max(c, Math.min(container.inner_length_mm - c - item.length_mm, item.x_mm + Math.round((point.x - origin.x) / scale / 10) * 10));
      const y = Math.max(c, Math.min(container.inner_width_mm - c - item.width_mm, item.y_mm + Math.round((point.z - origin.z) / scale / 10) * 10));
      const candidate = editRef.current.previewMove?.(item.id, x, y);
      directDrag.x = x; directDrag.y = y;
      directDrag.moved = directDrag.moved || Math.hypot(x - item.x_mm, y - item.y_mm) > 10;
      const p = candidate ?? { ...item, x_mm: x, y_mm: y };
      proxy.position.set((p.x_mm + p.length_mm / 2 - container.inner_length_mm / 2) * scale,
        (p.z_mm + p.height_mm / 2 - container.inner_height_mm / 2) * scale,
        (p.y_mm + p.width_mm / 2 - container.inner_width_mm / 2) * scale);
      (proxy.material as THREE.MeshBasicMaterial).color.set(candidate ? 0xe8aa3b : 0xdc463d);
    };
    const directUp = (event: PointerEvent) => {
      if (!directDrag) return;
      event.stopImmediatePropagation();
      const { item, x, y, moved, pointerId } = directDrag;
      if (renderer.domElement.hasPointerCapture(pointerId)) renderer.domElement.releasePointerCapture(pointerId);
      cancelDrag();
      (proxy.material as THREE.MeshBasicMaterial).color.set(0xe8aa3b);
      if (moved) editRef.current.onMovePlacement?.(item.id, x, y);
    };
    renderer.domElement.addEventListener('pointerdown', directDown, true);
    renderer.domElement.addEventListener('pointermove', directMove, true);
    renderer.domElement.addEventListener('pointerup', directUp, true);

    let frame = 0;
    const animate = () => {
      controls.update();
      renderer.render(scene, camera);
      frame = requestAnimationFrame(animate);
    };
    animate();
    requestAnimationFrame(() => {
      try { onSnapshotRef.current?.(renderer.domElement.toDataURL("image/png")); } catch { /* Canvas export can be blocked by browser policy. */ }
    });

    const resize = () => {
      const nextWidth = Math.max(host.clientWidth, 320);
      const nextHeight = Math.max(host.clientHeight, 320);
      const aspectChanged = Math.abs(camera.aspect - nextWidth / nextHeight) > 0.1;
      camera.aspect = nextWidth / nextHeight;
      camera.setViewOffset(nextWidth, nextHeight, 0, nextHeight * 0.07, nextWidth, nextHeight);
      camera.updateProjectionMatrix();
      fitContainer(aspectChanged);
      renderer.setSize(nextWidth, nextHeight);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    if (observer) observer.observe(host);
    else window.addEventListener("resize", resize);
    rendererRef.current = { renderer, scene, camera };

    return () => {
      viewRef.current = { position: camera.position.clone(), target: controls.target.clone() };
      transform.detach();
      scene.remove(transform.getHelper());
      transform.dispose();
      transformRef.current = null;
      renderer.domElement.removeEventListener("pointercancel", cancelDrag);
      window.removeEventListener("keydown", escapeDrag);
      cancelAnimationFrame(frame);
      observer?.disconnect();
      if (!observer) window.removeEventListener("resize", resize);
      renderer.domElement.removeEventListener("pointerdown", handlePointer);
      renderer.domElement.removeEventListener('pointerdown', directDown, true);
      renderer.domElement.removeEventListener('pointermove', directMove, true);
      renderer.domElement.removeEventListener('pointerup', directUp, true);
      renderer.domElement.removeEventListener("webglcontextlost", handleContextLost);
      controls.dispose();
      scene.traverse((object) => {
        if (object instanceof THREE.Mesh || object instanceof THREE.LineSegments) {
          object.geometry.dispose();
          const material = object.material;
          if (Array.isArray(material)) material.forEach((item) => item.dispose());
          else material.dispose();
        }
      });
      renderer.dispose();
      host.replaceChildren();
      groupsRef.current = [];
      rendererRef.current = null;
    };
  }, [container, placements, colors]);

  useEffect(() => {
    const state = transformRef.current;
    if (!state) return;
    const p = placements.find(item => item.id === selectedPlacementId);
    if (!p || !editing || lockedCargoIds?.has(p.cargo_id)) {
      state.control.detach(); state.proxy.visible = false; return;
    }
    state.proxy.position.set((p.x_mm + p.length_mm / 2 - container.inner_length_mm / 2) * state.scale,
      (p.z_mm + p.height_mm / 2 - container.inner_height_mm / 2) * state.scale,
      (p.y_mm + p.width_mm / 2 - container.inner_width_mm / 2) * state.scale);
    state.proxy.scale.set(p.length_mm * state.scale, p.height_mm * state.scale, p.width_mm * state.scale);
    state.proxy.visible = true;
    state.control.attach(state.proxy);
  }, [selectedPlacementId, editing, placements, lockedCargoIds, container]);

  useEffect(() => {
    groupsRef.current.forEach(group => {
      group.placements.forEach((p, i) => group.mesh.setColorAt(i, new THREE.Color(invalidPlacementIds?.includes(p.id) ? "#ec5143" : p.id === selectedPlacementId ? "#f2ca70" : "#ffffff")));
      if (group.mesh.instanceColor) group.mesh.instanceColor.needsUpdate = true;
    });
  }, [invalidPlacementIds, selectedPlacementId, placements]);

  useEffect(() => {
    const hiddenMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
    groupsRef.current.forEach((group) => {
      group.placements.forEach((placement, index) => {
        const matrix = placement.step <= visibleStep ? group.matrices[index] : hiddenMatrix;
        group.mesh.setMatrixAt(index, matrix);
        group.outline.setMatrixAt(index, matrix);
      });
      group.mesh.instanceMatrix.needsUpdate = true;
      group.outline.instanceMatrix.needsUpdate = true;
    });
    const state = rendererRef.current;
    if (state) {
      state.renderer.render(state.scene, state.camera);
      try { onSnapshotRef.current?.(state.renderer.domElement.toDataURL("image/png")); } catch { /* Browser may block canvas export. */ }
    }
  }, [visibleStep, placements]);

  useEffect(() => {
    groupsRef.current.forEach((group) => {
      const cargoId = String(group.mesh.userData.cargoId);
      const dimmed = selectedCargoId != null && selectedCargoId !== cargoId;
      const material = group.mesh.material as THREE.MeshStandardMaterial;
      material.transparent = dimmed;
      material.opacity = dimmed ? 0.2 : 0.92;
      material.needsUpdate = true;
    });
  }, [selectedCargoId, placements]);

  return <div className="three-scene" ref={hostRef} />;
}

export function StaticLayout({ mode, container, placements, zones, cargoItems, selectedCargoId, onSelectCargo, onMovePlacement, testId = "layout-svg", compact, onSelectPlacement, selectedPlacementId, lockedCargoIds, lockedPlacementIds, invalidPlacementIds, previewMove, focusedRegion, renderAll = false }: {
  focusedRegion?: LayoutRegion | null;
  mode: Exclude<ViewMode, "3d">;
  container: ContainerSpec;
  placements: Placement[];
  zones?: Zone[];
  cargoItems: CargoInput[];
  selectedCargoId?: string | null;
  onSelectCargo?: (cargoId: string | null) => void;
  onMovePlacement?: (placementId: string, x_mm: number, y_mm: number) => void;
  testId?: string;
  compact?: boolean;
  onSelectPlacement?: Props["onSelectPlacement"];
  selectedPlacementId?: string | null;
  lockedCargoIds?: Set<string>;
  lockedPlacementIds?: Set<string>;
  invalidPlacementIds?: string[];
  previewMove?: Props['previewMove'];
  renderAll?: boolean;
}) {
  const drag = useRef<{ id: string; x: number; y: number; clientX: number; clientY: number } | null>(null);
  const [preview, setPreview] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const colors = cargoColorMap(cargoItems);
  const renderPlacements = !renderAll && placements.length > 1200 ? placements.slice(0, 1200) : placements;
  const cargoById = Object.fromEntries(cargoItems.map((cargo) => [cargo.id, cargo]));
  const isTop = mode === "top" || mode === "layers" || mode === "weight";
  const maximumLoad = renderPlacements.reduce((maximum, piece) => Math.max(maximum, piece.weight_g * 1_000_000 / Math.max(1, piece.length_mm * piece.width_mm)), 0);
  const totalWidth = isTop ? container.inner_length_mm : mode === "side" ? container.inner_length_mm : container.inner_width_mm;
  const totalHeight = isTop ? container.inner_width_mm : container.inner_height_mm;
  const fontSize = Math.max(totalWidth, totalHeight) / 42;
  const zoneKeys = new Set(placements.map((placement) => `${placement.cargo_id}:${placement.step}`));
  const visibleZones = (mode === "top" || mode === "layers" ? zones ?? [] : [])
    .filter((zone) => mode !== "layers" || zoneKeys.has(`${zone.cargo_id}:${zone.step}`));
  const showZones = visibleZones.length > 0 && visibleZones.length <= 30;
  return (
<svg className="layout-svg" viewBox={`0 0 ${totalWidth} ${totalHeight}`} role="img" aria-label={`${VIEW_LABELS[mode]} 装柜布局图`} data-testid={testId} data-visible-count={placements.length}>
      <rect width={totalWidth} height={totalHeight} fill="#f4f6f3" stroke="#59665f" strokeWidth={Math.max(totalWidth, totalHeight) / 300} />
      {renderPlacements.map((placement) => {
        const x = mode === "door" ? placement.y_mm : placement.x_mm;
        const y = isTop
          ? placement.y_mm
          : totalHeight - placement.z_mm - placement.height_mm;
        const width = mode === "door" ? placement.width_mm : placement.length_mm;
        const height = isTop ? placement.width_mm : placement.height_mm;
        const dimmed = selectedCargoId != null && selectedCargoId !== placement.cargo_id;
        return (
            <g key={placement.id} onClick={() => onSelectPlacement ? onSelectPlacement(placement.id) : onSelectCargo?.(placement.cargo_id)}
              transform={preview?.id === placement.id ? `translate(${preview.dx} ${preview.dy})` : undefined}
              onPointerDown={event => {
                if (!onMovePlacement || compact || mode !== "top" || lockedCargoIds?.has(placement.cargo_id) || lockedPlacementIds?.has(placement.id)) return;
                const svg = event.currentTarget.ownerSVGElement;
                const matrix = svg?.getScreenCTM();
                if (!svg || !matrix) return;
                const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
                const origin = point.matrixTransform(matrix.inverse());
                drag.current = { id: placement.id, x: origin.x, y: origin.y, clientX: event.clientX, clientY: event.clientY };
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={event => {
                if (drag.current?.id !== placement.id) return;
                const svg = event.currentTarget.ownerSVGElement; const matrix = svg?.getScreenCTM();
                if (!svg || !matrix) return;
                const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
                const dest = point.matrixTransform(matrix.inverse());
                const dx = Math.round((dest.x - drag.current.x) / 10) * 10;
                const dy = Math.round((dest.y - drag.current.y) / 10) * 10;
                const candidate = previewMove?.(placement.id, placement.x_mm + dx, placement.y_mm + dy);
                if (previewMove) {
                  const c = container.clearance_mm ?? 0;
                  setPreview({ id: placement.id,
                    dx: (candidate?.x_mm ?? Math.max(c, Math.min(container.inner_length_mm - c - placement.length_mm, placement.x_mm + dx))) - placement.x_mm,
                    dy: (candidate?.y_mm ?? Math.max(c, Math.min(container.inner_width_mm - c - placement.width_mm, placement.y_mm + dy))) - placement.y_mm });
                }
                else setPreview({ id: placement.id, dx, dy });
              }}
              onPointerCancel={() => { drag.current = null; setPreview(null); }}
              onPointerUp={event => {
                const origin = drag.current;
                if (origin?.id === placement.id && preview?.id === placement.id && Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY) > 4) onMovePlacement?.(placement.id, placement.x_mm + preview.dx, placement.y_mm + preview.dy);
                drag.current = null; setPreview(null);
              }} className="layout-item" opacity={dimmed ? 0.2 : 1}>
            <rect x={x} y={y} width={width} height={height} fill={invalidPlacementIds?.includes(placement.id) ? "#dc463d" : mode === 'weight' ? heatColor(placement.weight_g * 1_000_000 / Math.max(1, placement.length_mm * placement.width_mm), maximumLoad) : colors[placement.cargo_id] ?? "#7b8680"} stroke={selectedPlacementId === placement.id ? "#f0b22b" : lockedPlacementIds?.has(placement.id) ? "#102d47" : "#173029"} strokeWidth={Math.max(totalWidth, totalHeight) / (selectedPlacementId === placement.id ? 220 : lockedPlacementIds?.has(placement.id) ? 350 : 850)} />
            {!compact && width > fontSize * 3 && height > fontSize * 1.5 && <text x={x + width / 2} y={y + height / 2} dominantBaseline="middle" textAnchor="middle" fontSize={fontSize} fill="white">{cargoById[placement.cargo_id]?.sku ?? placement.cargo_id}</text>}
          </g>
        );
      })}
      {!compact && showZones && visibleZones.map((zone) => (
        <g key={`zone-${zone.step}-${zone.cargo_id}-${zone.x_mm}-${zone.y_mm}`} className="layout-zone" data-testid="layout-zone">
          <rect x={zone.x_mm} y={zone.y_mm} width={zone.length_mm} height={zone.width_mm} className="zone-outline" />
          <circle className="zone-badge" cx={zone.x_mm + fontSize * 1.4} cy={zone.y_mm + fontSize * 1.4} r={fontSize * 0.9} />
          <text className="zone-badge-text" x={zone.x_mm + fontSize * 1.4} y={zone.y_mm + fontSize * 1.4} dominantBaseline="middle" textAnchor="middle" fontSize={fontSize} fill="white">{zone.step}</text>
          {zone.length_mm > fontSize * 3.5 && zone.width_mm > fontSize * 2 && (
            <text x={zone.x_mm + zone.length_mm / 2} y={zone.y_mm + zone.width_mm / 2 + fontSize * 1.3} textAnchor="middle" dominantBaseline="middle" fontSize={fontSize * 1.1} fontWeight="bold" fill="#173029" stroke="#ffffff" strokeWidth={fontSize * 0.22} paintOrder="stroke">
              {cargoById[zone.cargo_id]?.sku ?? zone.cargo_id} ×{zone.piece_count}
            </text>
          )}
        </g>
      ))}
      {mode === "door" && <text x={totalWidth / 2} y={fontSize * 1.2} textAnchor="middle" fontSize={fontSize} fill="#46534d">柜门视角</text>}
      {focusedRegion && isTop && <rect data-testid="focused-risk-region" x={focusedRegion.x_mm} y={focusedRegion.y_mm} width={focusedRegion.length_mm} height={focusedRegion.width_mm} fill="#d977061f" stroke="#b45309" strokeWidth={totalWidth/200} strokeDasharray={`${totalWidth/100} ${totalWidth/150}`} pointerEvents="none"><title>空白区域包围范围（可能含边缘货物）</title></rect>}
    </svg>
  );
}

function heatColor(loadPerArea: number, maximum: number): string {
  const intensity = maximum > 0 ? Math.log1p(loadPerArea) / Math.log1p(maximum) : 0;
  const red = Math.round(44 + intensity * 190);
  const green = Math.round(112 - intensity * 72);
  const blue = Math.round(170 - intensity * 135);
  return 'rgb(' + red + ' ' + green + ' ' + blue + ')';
}

export function LoadVisualizer({ container, solution, cargoItems, selectedCargoId, onSelectCargo, onSnapshot, lockedCargoIds, lockedPlacementIds, onToggleLockCargo, onRotateCargo, onSwapCargo, swapSourceCargoId, onMovePlacement, selectedPlacementId, onSelectPlacement, editing, hideLegend, invalidPlacementIds, previewMove, focusedRegion }: Props) {
  const [mode, setMode] = useState<ViewMode>("3d");
  const [threeUnavailable, setThreeUnavailable] = useState(false);
  const maxStep = Math.max(1, ...solution.placements.map((item) => item.step));
  const [step, setStep] = useState(maxStep);
  const layers = useMemo(
    () => [...new Set(solution.placements.map((item) => item.z_mm))].sort((a, b) => a - b),
    [solution.placements],
  );
  const [layerIndex, setLayerIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const colors = useMemo(() => cargoColorMap(cargoItems), [cargoItems]);
  const renderThreePlacements = useMemo(() => solution.placements.length > 1200 ? solution.placements.slice(0, 1200) : solution.placements, [solution.placements]);

  useEffect(() => { setStep(maxStep); setPlaying(false); setLayerIndex(0); }, [solution.profile, maxStep]);
  useEffect(()=>{
    if (!focusedRegion) return;
    setMode('layers');setStep(maxStep);setLayerIndex(Math.max(0,layers.indexOf(focusedRegion.z_mm)));setPlaying(false);
    document.querySelector('[data-risk-viewer]')?.scrollIntoView?.({block:'center',behavior:'smooth'});
  },[focusedRegion,solution.placements]);
  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setStep((current) => current >= maxStep ? 1 : current + 1);
    }, 850);
    return () => window.clearInterval(timer);
  }, [playing, maxStep]);

  const changeMode = (nextMode: ViewMode) => {
    setMode(nextMode);
    if (nextMode === "3d") setThreeUnavailable(false);
  };
  const handleThreeUnavailable = () => {
    setThreeUnavailable(true);
    setMode("top");
  };

  const visible = useMemo(() => {
    const byStep = solution.placements.filter((item) => item.step <= step);
    return mode === "layers" ? byStep.filter((item) => item.z_mm === layers[layerIndex]) : byStep;
  }, [solution.placements, step, mode, layers, layerIndex]);
  const modes: Array<{ id: ViewMode; label: string; icon: typeof Box }> = [
    { id: "3d", label: "3D", icon: Box },
    { id: "top", label: "俯视", icon: RectangleHorizontal },
    { id: "side", label: "侧视", icon: ScanLine },
    { id: "door", label: "柜门", icon: DoorOpen },
    { id: "layers", label: "分层", icon: Layers3 },
    { id: "weight", label: "重量热力", icon: Weight },
  ];

  return (
    <div className="load-visualizer" data-risk-viewer>
      <div className="visual-controls no-print">
        <div className="view-switcher" role="group" aria-label="布局视图">
          {modes.map(({ id, label, icon: Icon }) => <button key={id} type="button" className={mode === id ? "is-active" : ""} aria-label={label} title={label} aria-pressed={mode === id} onClick={() => changeMode(id)}><Icon size={16} /><span>{label}</span></button>)}
        </div>
        <div className="step-control">
          <button type="button" className="icon-button" aria-label={playing ? "暂停装载演示" : "播放装载演示"} title={playing ? "暂停" : "播放"} onClick={() => setPlaying((value) => !value)}>{playing ? <Pause size={16} /> : <Play size={16} />}</button>
          <label><span>步骤 {step}/{maxStep}</span><input aria-label="装载步骤" type="range" min="1" max={maxStep} value={step} onChange={(event) => setStep(Number(event.target.value))} /></label>
        </div>
      </div>

      <div className="visual-stage">
        {solution.placements.length > 1200 && <div className="visual-fallback" role="status">大订单视图已优化显示，作业单仍包含全部 {solution.placements.length} 件货物。</div>}
        {mode === "3d" && !threeUnavailable ? <ThreeScene container={container} placements={renderThreePlacements} visibleStep={step} colors={colors} selectedCargoId={selectedCargoId} onSelectCargo={onSelectCargo} onSnapshot={onSnapshot} onUnavailable={handleThreeUnavailable} selectedPlacementId={selectedPlacementId} onSelectPlacement={onSelectPlacement} onMovePlacement={onMovePlacement} editing={editing} lockedCargoIds={lockedCargoIds} lockedPlacementIds={lockedPlacementIds} invalidPlacementIds={invalidPlacementIds} previewMove={previewMove} /> : (
          <>
            {threeUnavailable && mode === "top" && <div className="visual-fallback" role="status" aria-live="polite">当前设备不支持 3D，已自动切换为二维俯视图。</div>}
            <StaticLayout mode={mode === "3d" ? "top" : mode} container={container} placements={visible} zones={solution.zones} cargoItems={cargoItems} selectedCargoId={selectedCargoId} onSelectCargo={onSelectCargo} onSelectPlacement={onSelectPlacement} selectedPlacementId={selectedPlacementId} lockedCargoIds={lockedCargoIds} lockedPlacementIds={lockedPlacementIds} invalidPlacementIds={invalidPlacementIds} onMovePlacement={onMovePlacement} previewMove={previewMove} focusedRegion={mode==='layers'&&layers[layerIndex]===focusedRegion?.z_mm?focusedRegion:null} />
          </>
        )}
      </div>
      {mode === 'weight' && <div className="weight-legend" role="status"><span>颜色表示单件底面估算载荷 kg/m²</span><i aria-label="由低到高" /></div>}
      {solution.placements.length > 1200 && <p className="visual-render-note" role="status">3D 与俯视图显示前 1,200 件以保持响应，仓库作业单仍包含全部 {solution.placements.length} 件。</p>}

      {mode === "layers" && layers.length > 0 && <label className="layer-control no-print"><span>层高 {(layers[layerIndex] / 10).toFixed(1)} cm</span><input aria-label="查看层高" type="range" min="0" max={Math.max(0, layers.length - 1)} value={layerIndex} onChange={(event) => setLayerIndex(Number(event.target.value))} /></label>}
      {!hideLegend && <div className="cargo-legend no-print">
        {cargoItems.map((cargo) => <span className="cargo-legend-item" key={cargo.id}><button type="button" className={selectedCargoId === cargo.id ? "is-active" : ""} onClick={() => onSelectCargo?.(selectedCargoId === cargo.id ? null : cargo.id)}><i style={{ background: colors[cargo.id] }} />{cargo.sku}</button>{onRotateCargo && <button type="button" className="cargo-lock-button" aria-label={`旋转 ${cargo.sku}`} onClick={() => onRotateCargo?.(cargo.id)}>旋转</button>}{swapSourceCargoId && swapSourceCargoId !== cargo.id && <button type="button" className="cargo-lock-button" aria-label={`交换 ${cargo.sku}`} onClick={() => onSwapCargo?.(cargo.id)}>交换</button>}{onToggleLockCargo && <button type="button" className={`cargo-lock-button ${lockedCargoIds?.has(cargo.id) ? "is-locked" : ""}`} aria-label={`${lockedCargoIds?.has(cargo.id) ? "解锁" : "锁定"} ${cargo.sku}`} onClick={() => onToggleLockCargo?.(cargo.id)}>{lockedCargoIds?.has(cargo.id) ? "已锁定" : "锁定"}</button>}</span>)}
      </div>}
    </div>
  );
}
