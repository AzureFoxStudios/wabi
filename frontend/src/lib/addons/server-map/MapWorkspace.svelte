<script lang="ts">
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
	import { onMount, tick } from 'svelte';
	import { hasAddonCapability } from '$lib/addonInventory';
	import { currentUser } from '$lib/socket';
	import { getAuthToken } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { withoutPlace } from '$lib/privacy/photoPlace';
	import {
		buildMapEmbedUrl,
		buildMapExternalUrl,
		ensureMapFocus,
		focusMapPlace,
		focusedMapLayerId,
		focusedMapPlace,
		focusedMapPoiId
	} from '$lib/mapWorkspace';
	import { openModelViewport } from '$lib/modelViewportTab';
	import {
		mapDisplayPreferences,
		setMapPoiDisplayPreference
	} from '$lib/mapDisplayPreferences';
	import {
		createEmptyPlaceDraft,
		createEmptyMapLayerDraft,
		createEmptyPoiDraft,
		createPlaceDraft,
		deletePlace,
		loadPlaceRegistry,
		placeRegistry,
		placeRegistryLoading,
		placeRegistryLoaded,
		resolvePlaceAssetUrl,
		savePlaceDraft,
		type PlaceDraft,
		type PlaceMapLayerDraft,
		type PlacePoiDraft,
		type PlaceRecord
	} from '$lib/placeRegistry';
	import {
		buildDraftPreview,
		buildDraftValidationIssues,
		clampNormalized,
		formatMapPlaceMeta,
		normalizeKey,
		normalizeRotationDegrees,
		parseCoordinate
	} from './mapWorkspaceHelpers';

	import { matchingPlaces } from '$lib/placeMatches';
	import MapPlaceSidebar from './map/MapPlaceSidebar.svelte';
	import { openedThing, type Thing } from '$lib/context-menu/openThing';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { placeThing } from './map/placeThing';
	import MapCompactToolbar from './map/MapCompactToolbar.svelte';
	import MapPlaceHeader from './map/MapPlaceHeader.svelte';
	import MapEmptyStage from './map/MapEmptyStage.svelte';
	import MapViewportDetails from './map/MapViewportDetails.svelte';

	export let variant: 'compact' | 'full' | 'detached' = 'full';
	export let initialPlaceId: string | null = null;
	export let preview = false;
	export let previewLayerId: string | null = null;
	export let previewPoiId: string | null = null;
	let previewPlace: PlaceRecord | null = null;
	$: requestedLayerId = preview ? previewLayerId : $focusedMapLayerId;
	$: requestedPoiId = preview ? previewPoiId : $focusedMapPoiId;

	type SurfaceMode = 'custom' | 'osm';

	type EditorMode = 'view' | 'edit' | 'new';

	const MAP_BASE_WIDTH = 1000;
	const DEFAULT_IMAGE_WIDTH = 1600;
	const DEFAULT_IMAGE_HEIGHT = 1000;
	const MIN_ZOOM = 0.35;
	const MAX_ZOOM = 4;

	let searchQuery = '';
	let placesOpen = false;
	let loading = false;
	let loadError = '';
	let lastRequestedInitialPlaceId: string | null = null;
	let lastAppliedFocusContextKey = '';
	let lastViewportResetKey = '';

	let surfaceMode: SurfaceMode = 'custom';
	let editorMode: EditorMode = 'view';
	let editorSnapshot = '';
	let saveBusy = false;
	let deleteBusy = false;
	let uploadBusy = false;
	let selectedLayerId = '';
	let selectedPoiId = '';
	let selectedDraftLayerIndex = -1;
	let selectedDraftPoiIndex = -1;
	let placingPoiIndex = -1;

	let placeDraft: PlaceDraft = createEmptyPlaceDraft();
	let customMapViewport: HTMLDivElement | null = null;
	let mapUploadInput: HTMLInputElement | null = null;
	let latitudeInput: HTMLInputElement | null = null;

	let customMapNaturalWidth = DEFAULT_IMAGE_WIDTH;
	let customMapNaturalHeight = DEFAULT_IMAGE_HEIGHT;
	let mapZoom = 1;
	let mapPanX = 0;
	let mapPanY = 0;
	let viewRotation = 0;
	let modelViewerAvailable = false;
	let isPanning = false;
	let panStartX = 0;
	let panStartY = 0;
	let panOriginX = 0;
	let panOriginY = 0;
	let panMoved = false;
	let suppressViewportClick = false;

	$: normalizedQuery = searchQuery.trim().toLowerCase();
	$: visiblePlaces = matchingPlaces($placeRegistry, normalizedQuery);
	$: activePlace = preview ? (previewPlace || $placeRegistry.find(place => place.id === initialPlaceId || place.slug === initialPlaceId) || visiblePlaces[0] || null) :
		($focusedMapPlace &&
			visiblePlaces.find(
				(place) => place.id === $focusedMapPlace?.id || place.slug === $focusedMapPlace?.slug
			)) ||
		$focusedMapPlace ||
		visiblePlaces[0] ||
		null;
	$: isCompactLayout = variant === 'compact';
	$: compactPlaceSuggestions = isCompactLayout && normalizedQuery ? visiblePlaces.slice(0, 12) : [];
	$: canManagePlaces =
		!preview && variant !== 'compact' &&
		($currentUser?.highestRole === 'owner' || $currentUser?.highestRole === 'admin');
	$: draftPreviewPlace = buildDraftPreview(placeDraft, editorMode !== 'view');
	$: stagePlace = editorMode === 'view' ? activePlace : draftPreviewPlace;
	$: embedUrl = buildMapEmbedUrl(stagePlace, variant);
	$: externalUrl = buildMapExternalUrl(stagePlace);
	$: stageMapLayers = stagePlace?.mapLayers || [];
	$: if (stageMapLayers.length === 0) {
		selectedLayerId = '';
	} else if (!stageMapLayers.some((layer) => layer.id === selectedLayerId)) {
		selectedLayerId = stageMapLayers[0].id;
	}
	$: activeMapLayer =
		stageMapLayers.find((layer) => layer.id === selectedLayerId) || stageMapLayers[0] || null;
	$: mapImageUrl = resolvePlaceAssetUrl(activeMapLayer?.imageUrl || stagePlace?.mapImageUrl);
	// Plain: the viewer remembers a model by it, and signs it when it loads.
	$: modelUrl = resolvePlaceAssetUrl(stagePlace?.modelUrl) && plainUploadUrl(resolvePlaceAssetUrl(stagePlace?.modelUrl)!);
	$: surfaceHasCustom = Boolean(mapImageUrl);
	$: surfaceHasOsm = Boolean(embedUrl);
	$: allStagePois = stagePlace?.pois || [];
	$: stagePois =
		stageMapLayers.length === 0
			? allStagePois
			: allStagePois.filter((poi) => !poi.layerId || poi.layerId === selectedLayerId);
	$: {
		const focusContextKey = `${editorMode}:${stagePlace?.id || 'none'}:${requestedLayerId || 'none'}:${requestedPoiId || 'none'}`;
		if (editorMode !== 'view' || !stagePlace) {
			lastAppliedFocusContextKey = '';
		} else if (focusContextKey !== lastAppliedFocusContextKey) {
			lastAppliedFocusContextKey = focusContextKey;
			const focusedPoi =
				requestedPoiId ? allStagePois.find((poi) => poi.id === requestedPoiId) || null : null;
			const nextLayerId =
				(focusedPoi?.layerId && stageMapLayers.some((layer) => layer.id === focusedPoi.layerId)
					? focusedPoi.layerId
					: null) ||
				(requestedLayerId && stageMapLayers.some((layer) => layer.id === requestedLayerId)
					? requestedLayerId
					: null);
			if (nextLayerId) {
				selectedLayerId = nextLayerId;
			}
			if (focusedPoi) {
				selectedPoiId = focusedPoi.id;
			}
		}
	}
	$: poiDisplayPreference = $mapDisplayPreferences.poiDisplayMode;
	$: mapBaseHeight = Math.max(
		340,
		Math.round(MAP_BASE_WIDTH * (customMapNaturalHeight / Math.max(customMapNaturalWidth, 1)))
	);
	$: editorDirty = editorMode !== 'view' && JSON.stringify(placeDraft) !== editorSnapshot;
	$: draftPlaceIdPreview = normalizeKey(placeDraft.id || placeDraft.name || 'draft-place');
	$: draftNeedsMapHint =
		editorMode !== 'view' &&
		placeDraft.mapLayers.length === 0 &&
		parseCoordinate(placeDraft.lat) == null &&
		parseCoordinate(placeDraft.lon) == null;
	$: draftValidationIssues = buildDraftValidationIssues(placeDraft);
	$: canSaveDraft =
		Boolean(placeDraft.name.trim()) &&
		draftValidationIssues.length === 0 &&
		!saveBusy &&
		!uploadBusy;

	$: if (stagePois.length === 0) {
		selectedPoiId = '';
	} else if (!stagePois.some((poi) => poi.id === selectedPoiId)) {
		selectedPoiId = stagePois[0].id;
	}
	$: selectedPoi = stagePois.find((poi) => poi.id === selectedPoiId) || null;

	$: if (placeDraft.pois.length === 0) {
		selectedDraftPoiIndex = -1;
		placingPoiIndex = -1;
	} else if (selectedDraftPoiIndex < 0 || selectedDraftPoiIndex >= placeDraft.pois.length) {
		selectedDraftPoiIndex = 0;
	}
	$: if (placeDraft.mapLayers.length === 0) {
		selectedDraftLayerIndex = -1;
	} else if (selectedDraftLayerIndex < 0 || selectedDraftLayerIndex >= placeDraft.mapLayers.length) {
		selectedDraftLayerIndex = 0;
	}
	$: selectedDraftLayer =
		selectedDraftLayerIndex >= 0 ? placeDraft.mapLayers[selectedDraftLayerIndex] || null : null;
	$: selectedDraftPoi =
		selectedDraftPoiIndex >= 0 ? placeDraft.pois[selectedDraftPoiIndex] || null : null;

	$: if (surfaceHasCustom) {
		if (surfaceMode !== 'custom' && !surfaceHasOsm) {
			surfaceMode = 'custom';
		}
	} else if (surfaceHasOsm) {
		surfaceMode = 'osm';
	} else {
		surfaceMode = 'custom';
	}

	$: {
		const resetKey = `${stagePlace?.id || 'none'}:${activeMapLayer?.id || 'none'}:${mapImageUrl || 'none'}:${surfaceMode}`;
		if (resetKey !== lastViewportResetKey) {
			lastViewportResetKey = resetKey;
			viewRotation = normalizeRotationDegrees(activeMapLayer?.rotation ?? stagePlace?.mapRotation ?? 0);
			void scheduleViewportReset();
		}
	}

	$: if (initialPlaceId && initialPlaceId !== lastRequestedInitialPlaceId) {
		lastRequestedInitialPlaceId = initialPlaceId;
		void focusInitialPlace(initialPlaceId);
	}

	onMount(() => {
		void detectAddonCapabilities();
		void hydrateWorkspace();
	});

	async function detectAddonCapabilities(): Promise<void> {
		modelViewerAvailable = await hasAddonCapability('model-viewer');
	}

	function rotatePoint(x: number, y: number, degrees: number): { x: number; y: number } {
		const radians = (degrees * Math.PI) / 180;
		const cosine = Math.cos(radians);
		const sine = Math.sin(radians);
		const centerX = MAP_BASE_WIDTH / 2;
		const centerY = mapBaseHeight / 2;
		const dx = x - centerX;
		const dy = y - centerY;
		return {
			x: dx * cosine - dy * sine + centerX,
			y: dx * sine + dy * cosine + centerY
		};
	}

	function mapPointToViewPoint(x: number, y: number): { x: number; y: number } {
		return rotatePoint(x, y, viewRotation);
	}

	function screenPointToMapPoint(pointerX: number, pointerY: number): { x: number; y: number } {
		const localX = (pointerX - mapPanX) / mapZoom;
		const localY = (pointerY - mapPanY) / mapZoom;
		return rotatePoint(localX, localY, -viewRotation);
	}

	function zoomViewportAroundPoint(nextZoom: number, pointerX: number, pointerY: number): void {
		const clampedZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoom));
		const mapPoint = screenPointToMapPoint(pointerX, pointerY);
		mapZoom = clampedZoom;
		const rotatedPoint = mapPointToViewPoint(mapPoint.x, mapPoint.y);
		mapPanX = pointerX - rotatedPoint.x * clampedZoom;
		mapPanY = pointerY - rotatedPoint.y * clampedZoom;
	}

	function syncPrimaryLayerFields(): void {
		const primaryLayer = placeDraft.mapLayers[0] || null;
		const nextMapImageUrl = primaryLayer?.imageUrl || '';
		const nextMapRotation = primaryLayer?.rotation || '0';
		if (placeDraft.mapImageUrl === nextMapImageUrl && placeDraft.mapRotation === nextMapRotation) return;
		placeDraft = {
			...placeDraft,
			mapImageUrl: nextMapImageUrl,
			mapRotation: nextMapRotation
		};
	}

	function setEditorSnapshot(): void {
		editorSnapshot = JSON.stringify(placeDraft);
	}

	function seedEditorFromPlace(place: PlaceRecord | null): void {
		placeDraft = createPlaceDraft(place);
		selectedDraftLayerIndex = placeDraft.mapLayers.length > 0 ? 0 : -1;
		selectedLayerId = placeDraft.mapLayers[0]?.id || place?.mapLayers?.[0]?.id || '';
		selectedDraftPoiIndex = placeDraft.pois.length > 0 ? 0 : -1;
		placingPoiIndex = -1;
		setEditorSnapshot();
	}

	async function maybeDiscardDraft(): Promise<boolean> {
		return !editorDirty || (await confirmAction({ ...splitQuestion($_('map.confirm_discard')), confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true }));
	}

	async function hydrateWorkspace(): Promise<void> {
		loading = true;
		loadError = '';
		try {
			await loadPlaceRegistry(true);
			const focused = preview ? ($placeRegistry.find(place => place.id === initialPlaceId || place.slug === initialPlaceId) || null) : await ensureMapFocus(initialPlaceId);
			if (preview) previewPlace = focused;
			if (editorMode === 'view') {
				seedEditorFromPlace(focused);
			}
		} catch (error) {
			loadError = error instanceof Error ? error.message : $_('map.err_load');
		} finally {
			loading = false;
		}
	}

	async function focusInitialPlace(placeId: string | null): Promise<void> {
		try {
			await loadPlaceRegistry();
			const focused = preview ? ($placeRegistry.find(place => place.id === placeId || place.slug === placeId) || null) : await ensureMapFocus(placeId);
			if (preview) previewPlace = focused;
			if (editorMode === 'view') {
				seedEditorFromPlace(focused);
			}
		} catch (error) {
			loadError = error instanceof Error ? error.message : $_('map.err_focus');
		}
	}
	async function selectPlace(place: PlaceRecord): Promise<void> {
		if (!(await maybeDiscardDraft())) return;
		loadError = '';
		try {
			if (preview) previewPlace = place; else await focusMapPlace(place.id);
			editorMode = 'view';
			seedEditorFromPlace(place);
		} catch (error) {
			loadError = error instanceof Error ? error.message : $_('map.err_open_place');
		}
	}

	function getPlacePreviewUrl(place: PlaceRecord | null): string | null {
		if (!place) return null;
		const firstLayerImage =
			place.mapLayers.find((layer) => Boolean(resolvePlaceAssetUrl(layer.imageUrl)))?.imageUrl || null;
		return resolvePlaceAssetUrl(firstLayerImage || place.mapImageUrl || null);
	}

	async function scheduleViewportReset(): Promise<void> {
		await tick();
		if (surfaceMode === 'custom' && mapImageUrl) {
			resetCustomMapView();
		}
	}

	function resetCustomMapView(): void {
		if (!customMapViewport) return;
		const rect = customMapViewport.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return;
		const fitZoom = Math.min(rect.width / MAP_BASE_WIDTH, rect.height / mapBaseHeight);
		mapZoom = Math.max(MIN_ZOOM, Math.min(Math.max(fitZoom, 0.55), 1.35));
		mapPanX = (rect.width - MAP_BASE_WIDTH * mapZoom) / 2;
		mapPanY = (rect.height - mapBaseHeight * mapZoom) / 2;
	}

	function handleCustomMapImageLoad(event: Event): void {
		const target = event.currentTarget as HTMLImageElement | null;
		if (!target) return;
		if (target.naturalWidth > 0 && target.naturalHeight > 0) {
			customMapNaturalWidth = target.naturalWidth;
			customMapNaturalHeight = target.naturalHeight;
		}
		resetCustomMapView();
	}

	function handleViewportWheel(event: WheelEvent): void {
		if (surfaceMode !== 'custom' || !customMapViewport) return;
		event.preventDefault();
		const rect = customMapViewport.getBoundingClientRect();
		const pointerX = event.clientX - rect.left;
		const pointerY = event.clientY - rect.top;
		zoomViewportAroundPoint(mapZoom * (event.deltaY < 0 ? 1.12 : 0.89), pointerX, pointerY);
	}

	function handleViewportMouseDown(event: MouseEvent): void {
		if (surfaceMode !== 'custom' || event.button !== 0) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest('.poi-anchor') || target?.closest('.surface-toolbar')) return;
		isPanning = true;
		panStartX = event.clientX;
		panStartY = event.clientY;
		panOriginX = mapPanX;
		panOriginY = mapPanY;
		panMoved = false;
	}

	function handleWindowMouseMove(event: MouseEvent): void {
		if (!isPanning) return;
		const deltaX = event.clientX - panStartX;
		const deltaY = event.clientY - panStartY;
		if (!panMoved && Math.abs(deltaX) + Math.abs(deltaY) > 4) {
			panMoved = true;
		}
		mapPanX = panOriginX + deltaX;
		mapPanY = panOriginY + deltaY;
	}

	function handleWindowMouseUp(): void {
		if (!isPanning) return;
		isPanning = false;
		if (panMoved) {
			suppressViewportClick = true;
		}
	}

	function handleViewportClick(event: MouseEvent): void {
		if (suppressViewportClick) {
			suppressViewportClick = false;
			return;
		}
		if (surfaceMode !== 'custom' || placingPoiIndex < 0 || !customMapViewport) return;
		const rect = customMapViewport.getBoundingClientRect();
		const pointerX = event.clientX - rect.left;
		const pointerY = event.clientY - rect.top;
		const mapPoint = screenPointToMapPoint(pointerX, pointerY);
		const x = clampNormalized(mapPoint.x / MAP_BASE_WIDTH);
		const y = clampNormalized(mapPoint.y / mapBaseHeight);
		updateDraftPoiField(placingPoiIndex, 'x', x.toFixed(4));
		updateDraftPoiField(placingPoiIndex, 'y', y.toFixed(4));
		selectedDraftPoiIndex = placingPoiIndex;
		placingPoiIndex = -1;
	}

	function handleViewportKeydown(event: KeyboardEvent): void {
		if (surfaceMode !== 'custom' || !customMapViewport) return;
		const rect = customMapViewport.getBoundingClientRect();
		const centerX = rect.width / 2;
		const centerY = rect.height / 2;
		const panStep = Math.max(24, Math.round(36 + mapZoom * 18));

		switch (event.key) {
			case 'ArrowLeft':
				event.preventDefault();
				mapPanX -= panStep;
				return;
			case 'ArrowRight':
				event.preventDefault();
				mapPanX += panStep;
				return;
			case 'ArrowUp':
				event.preventDefault();
				mapPanY -= panStep;
				return;
			case 'ArrowDown':
				event.preventDefault();
				mapPanY += panStep;
				return;
			case '+':
			case '=':
				event.preventDefault();
				zoomViewportAroundPoint(mapZoom * 1.12, centerX, centerY);
				return;
			case '-':
			case '_':
				event.preventDefault();
				zoomViewportAroundPoint(mapZoom * 0.89, centerX, centerY);
				return;
			case '0':
				event.preventDefault();
				resetCustomMapView();
				return;
			case '[':
				event.preventDefault();
				rotateView(-15);
				return;
			case ']':
				event.preventDefault();
				rotateView(15);
				return;
			case 'n':
			case 'N':
				event.preventDefault();
				resetNorth();
				return;
			default:
				return;
		}
	}

	function rotateView(deltaDegrees: number): void {
		viewRotation = normalizeRotationDegrees(viewRotation + deltaDegrees);
	}

	function resetNorth(): void {
		viewRotation = 0;
	}

	function syncDraftRotationToView(): void {
		if (selectedDraftLayerIndex >= 0) {
			updateDraftMapLayerField(selectedDraftLayerIndex, 'rotation', String(viewRotation));
			return;
		}
		updateDraftField('mapRotation', String(viewRotation));
	}

	async function beginNewPlace(): Promise<void> {
		if (!(await maybeDiscardDraft())) return;
		editorMode = 'new';
		placeDraft = createEmptyPlaceDraft();
		selectedDraftLayerIndex = -1;
		selectedLayerId = '';
		selectedDraftPoiIndex = -1;
		placingPoiIndex = -1;
		setEditorSnapshot();
	}

	async function beginEditingCurrentPlace(): Promise<void> {
		if (!activePlace) return;
		if (!(await maybeDiscardDraft())) return;
		editorMode = 'edit';
		seedEditorFromPlace(activePlace);
	}

	/** Editing and deleting work on the place that is open: from the list it is opened first. */
	let placeMenu: (place: PlaceRecord) => Thing;
	$: placeMenu = (place) => placeThing(place, {
		open: () => selectPlace(place),
		...(canManagePlaces ? {
			edit: () => onPlace(place, beginEditingCurrentPlace),
			remove: () => onPlace(place, deleteCurrentPlaceRecord)
		} : {})
	});

	async function onPlace(place: PlaceRecord | undefined, act: () => Promise<void>): Promise<void> {
		if (place && place.id !== activePlace?.id) await selectPlace(place);
		await tick();
		if (!place || activePlace?.id === place.id) await act();
	}

	async function startQuickMapUpload(): Promise<void> {
		if (!canManagePlaces) return;
		if (editorMode === 'view') {
			if (activePlace) {
				beginEditingCurrentPlace();
			} else {
				beginNewPlace();
			}
		}
		if (editorMode === 'view') return;
		if (selectedDraftLayerIndex < 0) {
			addDraftMapLayer();
			await tick();
		}
		surfaceMode = 'custom';
		triggerMapUploadPicker();
	}

	async function startQuickOsmSetup(): Promise<void> {
		if (!canManagePlaces) return;
		if (editorMode === 'view') {
			if (activePlace) {
				beginEditingCurrentPlace();
			} else {
				beginNewPlace();
			}
		}
		if (editorMode === 'view') return;
		surfaceMode = 'osm';
		await tick();
		latitudeInput?.focus();
		latitudeInput?.select();
	}

	async function cancelEditing(): Promise<void> {
		if (!(await maybeDiscardDraft())) return;
		editorMode = 'view';
		seedEditorFromPlace(activePlace);
	}

	async function saveCurrentPlace(): Promise<void> {
		if (!canManagePlaces || saveBusy) return;
		if (!placeDraft.name.trim()) {
			loadError = $_('map.err_name_required');
			return;
		}
		saveBusy = true;
		loadError = '';
		try {
			await savePlaceDraft(placeDraft);
			const targetId = normalizeKey(placeDraft.id || placeDraft.name);
			await focusMapPlace(targetId);
			editorMode = 'view';
			await loadPlaceRegistry(true);
			seedEditorFromPlace($focusedMapPlace || null);
		} catch (error) {
			loadError = error instanceof Error ? error.message : $_('map.err_save');
		} finally {
			saveBusy = false;
		}
	}

	async function deleteCurrentPlaceRecord(): Promise<void> {
		const place = activePlace;
		if (!canManagePlaces || deleteBusy || !place) return;
		if (!(await confirmAction({ ...splitQuestion($_('map.confirm_delete', { values: { name: place.name } })), confirm: $_('ask.delete'), cancel: $_('common.cancel'), danger: true })) || deleteBusy) return;
		deleteBusy = true;
		loadError = '';
		try {
			await deletePlace(place.id);
			editorMode = 'view';
			await loadPlaceRegistry(true);
			const nextFocus = await ensureMapFocus(null);
			seedEditorFromPlace(nextFocus);
		} catch (error) {
			loadError = error instanceof Error ? error.message : $_('map.err_delete');
		} finally {
			deleteBusy = false;
		}
	}

	function updateDraftField(field: keyof PlaceDraft, value: string): void {
		placeDraft = { ...placeDraft, [field]: value };
	}

	function addDraftMapLayer(): void {
		const nextLayer = createEmptyMapLayerDraft();
		const nextLayers = [...placeDraft.mapLayers, nextLayer];
		placeDraft = { ...placeDraft, mapLayers: nextLayers };
		selectedDraftLayerIndex = nextLayers.length - 1;
		syncPrimaryLayerFields();
	}

	function duplicateDraftMapLayer(index: number): void {
		const target = placeDraft.mapLayers[index];
		if (!target) return;
		const copy: PlaceMapLayerDraft = {
			...target,
			id: `${target.id || `layer-${index + 1}`}-copy`,
			name: target.name ? `${target.name} Copy` : `Layer ${index + 2}`
		};
		const nextLayers = placeDraft.mapLayers.slice();
		nextLayers.splice(index + 1, 0, copy);
		placeDraft = { ...placeDraft, mapLayers: nextLayers };
		selectedDraftLayerIndex = index + 1;
		syncPrimaryLayerFields();
	}

	function updateDraftMapLayerField(index: number, field: keyof PlaceMapLayerDraft, value: string): void {
		const nextLayers = placeDraft.mapLayers.slice();
		if (!nextLayers[index]) return;
		nextLayers[index] = { ...nextLayers[index], [field]: value };
		placeDraft = { ...placeDraft, mapLayers: nextLayers };
		if (index === selectedDraftLayerIndex) {
			selectedLayerId = normalizeKey(nextLayers[index].id || nextLayers[index].name || nextLayers[index].floor || '');
		}
		syncPrimaryLayerFields();
	}

	async function removeDraftMapLayer(index: number): Promise<void> {
		const target = placeDraft.mapLayers[index];
		if (!target) return;
		if (!(await confirmAction({ ...splitQuestion($_('map.confirm_remove_layer', { values: { name: target.name || `#${index + 1}` } })), confirm: $_('ask.remove'), cancel: $_('common.cancel'), danger: true }))) return;
		const removedLayerId = normalizeKey(target.id || target.name || target.floor || '');
		const nextLayers = placeDraft.mapLayers.slice();
		nextLayers.splice(index, 1);
		const nextPois = placeDraft.pois.map((poi) =>
			normalizeKey(poi.layerId) === removedLayerId ? { ...poi, layerId: '' } : poi
		);
		placeDraft = { ...placeDraft, mapLayers: nextLayers, pois: nextPois };
		selectedDraftLayerIndex = nextLayers.length === 0 ? -1 : Math.min(index, nextLayers.length - 1);
		selectedLayerId =
			selectedDraftLayerIndex >= 0
				? normalizeKey(
						nextLayers[selectedDraftLayerIndex].id ||
						nextLayers[selectedDraftLayerIndex].name ||
						nextLayers[selectedDraftLayerIndex].floor ||
						''
					)
				: '';
		syncPrimaryLayerFields();
	}

	function selectDraftMapLayer(index: number): void {
		selectedDraftLayerIndex = index;
		const target = placeDraft.mapLayers[index];
		selectedLayerId = normalizeKey(target?.id || target?.name || target?.floor || '');
	}

	function addDraftPoi(): void {
		const nextPoi = createEmptyPoiDraft();
		if (selectedDraftLayer) {
			nextPoi.layerId = normalizeKey(selectedDraftLayer.id || selectedDraftLayer.name || selectedDraftLayer.floor || '');
		}
		const nextPois = [...placeDraft.pois, nextPoi];
		placeDraft = { ...placeDraft, pois: nextPois };
		selectedDraftPoiIndex = nextPois.length - 1;
		placingPoiIndex = nextPois.length - 1;
	}

	function duplicateDraftPoi(index: number): void {
		const target = placeDraft.pois[index];
		if (!target) return;
		const copy: PlacePoiDraft = {
			...target,
			id: `${target.id || `poi-${index + 1}`}-copy`,
			name: target.name ? `${target.name} Copy` : `POI ${index + 2}`
		};
		const nextPois = placeDraft.pois.slice();
		nextPois.splice(index + 1, 0, copy);
		placeDraft = { ...placeDraft, pois: nextPois };
		selectedDraftPoiIndex = index + 1;
		placingPoiIndex = -1;
	}

	function updateDraftPoiField(index: number, field: keyof PlacePoiDraft, value: string): void {
		const nextPois = placeDraft.pois.slice();
		if (!nextPois[index]) return;
		nextPois[index] = { ...nextPois[index], [field]: value };
		placeDraft = { ...placeDraft, pois: nextPois };
	}
	async function removeDraftPoi(index: number): Promise<void> {
		const target = placeDraft.pois[index];
		if (!target) return;
		if (!(await confirmAction({ ...splitQuestion($_('map.confirm_remove_poi', { values: { name: target.name || `#${index + 1}` } })), confirm: $_('ask.remove'), cancel: $_('common.cancel'), danger: true }))) return;
		const nextPois = placeDraft.pois.slice();
		nextPois.splice(index, 1);
		placeDraft = { ...placeDraft, pois: nextPois };
		selectedDraftPoiIndex = nextPois.length === 0 ? -1 : Math.min(index, nextPois.length - 1);
		if (placingPoiIndex === index) {
			placingPoiIndex = -1;
		} else if (placingPoiIndex > index) {
			placingPoiIndex -= 1;
		}
	}

	function startPoiPlacement(index: number): void {
		selectedDraftPoiIndex = index;
		if (selectedDraftLayer) {
			updateDraftPoiField(
				index,
				'layerId',
				normalizeKey(selectedDraftLayer.id || selectedDraftLayer.name || selectedDraftLayer.floor || '')
			);
			selectedLayerId = normalizeKey(selectedDraftLayer.id || selectedDraftLayer.name || selectedDraftLayer.floor || '');
		}
		placingPoiIndex = index;
		if (surfaceMode !== 'custom') {
			surfaceMode = 'custom';
		}
	}

	function cancelPoiPlacement(): void {
		placingPoiIndex = -1;
	}

	function clearMapImage(): void {
		if (selectedDraftLayerIndex >= 0) {
			updateDraftMapLayerField(selectedDraftLayerIndex, 'imageUrl', '');
		}
		placingPoiIndex = -1;
	}

	function triggerMapUploadPicker(): void {
		mapUploadInput?.click();
	}

	async function handleMapUploadChange(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement | null;
		const file = input?.files?.[0];
		if (!file) return;
		await uploadMapImage(file);
		if (input) {
			input.value = '';
		}
	}

	async function uploadMapImage(file: File): Promise<void> {
		if (!getAuthToken()) {
			loadError = $_('map.err_login_upload');
			return;
		}
		uploadBusy = true;
		loadError = '';
		try {
			const formData = new FormData();
			formData.append('file', await withoutPlace(file));
			const response = await fetch(`${getServerUrl()}/api/upload`, {
				method: 'POST',
				headers: {
					Authorization: `Bearer ${getAuthToken()}`
				},
				body: formData
			});
			const payload = await response.json().catch(() => ({}));
			if (!response.ok || !payload?.fileUrl) {
				throw new Error(payload?.error || $_('map.err_upload_status', { values: { status: response.status } }));
			}
			if (selectedDraftLayerIndex < 0) {
				addDraftMapLayer();
				await tick();
			}
			const targetIndex =
				selectedDraftLayerIndex >= 0 ? selectedDraftLayerIndex : Math.max(placeDraft.mapLayers.length - 1, 0);
			updateDraftMapLayerField(targetIndex, 'imageUrl', String(payload.fileUrl));
			surfaceMode = 'custom';
			await tick();
			resetCustomMapView();
		} catch (error) {
			loadError = error instanceof Error ? error.message : $_('map.err_upload');
		} finally {
			uploadBusy = false;
		}
	}

	function selectPoi(poiId: string): void {
		const targetPoi = allStagePois.find((poi) => poi.id === poiId) || null;
		if (targetPoi?.layerId && stageMapLayers.some((layer) => layer.id === targetPoi.layerId)) {
			selectedLayerId = targetPoi.layerId;
		}
		selectedPoiId = poiId;
	}

	function openPlaceModelViewport(): void {
		if (!modelUrl || !stagePlace) return;
		const preferredName = stagePlace.modelUrl
			? stagePlace.modelUrl.split('/').pop() || `${stagePlace.name} 3D`
			: `${stagePlace.name} 3D`;
		openModelViewport(modelUrl, preferredName);
	}
</script>

<svelte:window on:mousemove={handleWindowMouseMove} on:mouseup={handleWindowMouseUp} />

<div class="map-workspace {variant}" class:map-first={editorMode === 'view' && !isCompactLayout}>
	{#if !isCompactLayout}
	<button class="w-btn places-toggle" type="button" aria-expanded={placesOpen} on:click={() => placesOpen = !placesOpen}>{$_('map.places')} {visiblePlaces.length ? `(${visiblePlaces.length})` : ''}</button>
	<div class="places-flyout" class:places-open={placesOpen || editorMode !== 'view'}>
	<MapPlaceSidebar
		{variant}
		{searchQuery}
		{loading}
		{loadError}
		{canManagePlaces}
		{visiblePlaces}
		{activePlace}
		{editorMode}
		{normalizedQuery}
		on:refresh={() => void hydrateWorkspace()}
		on:searchChange={(event) => (searchQuery = event.detail)}
		on:newPlace={beginNewPlace}
		on:editPlace={(event) => void onPlace(event.detail, beginEditingCurrentPlace)}
		{placeMenu}
		on:selectPlace={(event) => void selectPlace(event.detail)}
	/>
	</div>
	{/if}

	<div class="map-stage">
		{#if isCompactLayout}
			<MapCompactToolbar
				bind:searchQuery
				{compactPlaceSuggestions}
				{activePlace}
				onselect={(place) => void selectPlace(place)}
			/>
		{/if}
		{#if stagePlace}
			{#if !isCompactLayout}
				<MapPlaceHeader
					menu={editorMode === 'view' ? openedThing(placeMenu(stagePlace)) : null}
					{stagePlace}
					{stageMapLayers}
					{allStagePois}
					{surfaceHasCustom}
					{surfaceHasOsm}
					{surfaceMode}
					{canManagePlaces}
					{uploadBusy}
					{externalUrl}
					{modelUrl}
					{modelViewerAvailable}
					{selectedLayerId}
					{poiDisplayPreference}
					{activeMapLayer}
					{stagePois}
					{isCompactLayout}
					{variant}
					on:startQuickMapUpload={() => void startQuickMapUpload()}
					on:startQuickOsmSetup={() => void startQuickOsmSetup()}
					on:openPlaceModelViewport={openPlaceModelViewport}
					on:changeSurfaceMode={(event) => (surfaceMode = event.detail)}
					on:changeLayerId={(event) => (selectedLayerId = event.detail)}
					on:changePoiDisplayPreference={(event) =>
						setMapPoiDisplayPreference(event.detail)}
				/>
			{:else}
				<div class="compact-stage-toolbar">
					<div class="compact-stage-summary">
						<strong>{stagePlace.name}</strong>
						<span>{$_((stageMapLayers.length || (stagePlace.mapImageUrl ? 1 : 0)) === 1 ? 'map.layers_one' : 'map.layers_other', { values: { count: stageMapLayers.length || (stagePlace.mapImageUrl ? 1 : 0) } })}{#if allStagePois.length > 0} | {$_(allStagePois.length === 1 ? 'map.pois_one' : 'map.pois_other', { values: { count: allStagePois.length } })}{/if}</span>
					</div>
					<div class="compact-stage-controls">
						{#if editorMode === 'view'}<ThingDots thing={openedThing(placeMenu(stagePlace))} />{/if}
						{#if stageMapLayers.length > 1}
							<label class="display-mode-field compact-display-mode-field">
								<span>{$_('message_content.layer_label')}</span>
								<select value={selectedLayerId} on:change={(event) => (selectedLayerId = (event.currentTarget as HTMLSelectElement).value)}>
									{#each stageMapLayers as layer (layer.id)}
										<option value={layer.id}>{layer.name}{layer.floor ? ` | ${$_('map.floor_n', { values: { n: layer.floor } })}` : ''}</option>
									{/each}
								</select>
							</label>
						{/if}
						{#if surfaceHasCustom && surfaceHasOsm}
							<div class="w-seg" role="group" aria-label={$_('map.surface_selector')}>
								<button type="button" aria-pressed={surfaceMode === 'custom'} on:click={() => (surfaceMode = 'custom')}>{$_('emoji_picker.filters.custom')}</button>
								<button type="button" aria-pressed={surfaceMode === 'osm'} on:click={() => (surfaceMode = 'osm')}>{$_('map.surface_osm')}</button>
							</div>
						{/if}
					</div>
				</div>
			{/if}

				<div class="stage-grid">
					<MapViewportDetails
						{stagePlace}
						{stageMapLayers}
						{stagePois}
						{allStagePois}
						{selectedPoi}
						{poiDisplayPreference}
						{surfaceMode}
						{mapImageUrl}
						{embedUrl}
						{canManagePlaces}
						{uploadBusy}
						{placingPoiIndex}
						{placeDraft}
						{MAP_BASE_WIDTH}
						{mapBaseHeight}
						{mapZoom}
						{mapPanX}
						{mapPanY}
						{viewRotation}
						{isCompactLayout}
						bind:customMapViewport
						on:selectPoi={(event) => selectPoi(event.detail)}
						on:viewportClick={(event) => handleViewportClick(event.detail)}
						on:viewportWheel={(event) => handleViewportWheel(event.detail)}
						on:viewportMouseDown={(event) => handleViewportMouseDown(event.detail)}
						on:viewportKeydown={(event) => handleViewportKeydown(event.detail)}
						on:customMapImageLoad={(event) => handleCustomMapImageLoad(event.detail)}
						on:rotateView={(event) => rotateView(event.detail)}
						on:resetNorth={resetNorth}
						on:resetCustomMapView={resetCustomMapView}
						on:cancelPoiPlacement={cancelPoiPlacement}
						on:startQuickMapUpload={() => void startQuickMapUpload()}
						on:startQuickOsmSetup={() => void startQuickOsmSetup()}
					>

					{#if canManagePlaces && variant !== 'compact'}
						<div class="detail-card editor-card">
							<div class="editor-header">
								<h4>{editorMode === 'new' ? $_('map.new_place') : editorMode === 'edit' ? $_('map.edit_place') : $_('map.manage_place')}</h4>
								{#if editorMode !== 'view'}
									<span class="editor-status">{editorDirty ? $_('map.unsaved') : $_('reader_doc.saved_locally')}</span>
								{/if}
							</div>

							{#if editorMode === 'view'}
								<div class="editor-actions">
									<button class="w-btn w-btn--sm" type="button" on:click={beginNewPlace}>{$_('map.new_place')}</button>
									<button class="w-btn w-btn--sm" type="button" on:click={beginEditingCurrentPlace} disabled={!activePlace}>{$_('map.edit_current')}</button>
									<button class="w-btn w-btn--danger w-btn--sm" type="button" on:click={() => void deleteCurrentPlaceRecord()} disabled={!activePlace || deleteBusy}>
										{deleteBusy ? $_('map.deleting') : $_('admin.actions.delete')}
									</button>
								</div>
							{:else}
								<div class="editor-grid">
									<label><span>{$_('map.id')}</span><input type="text" value={placeDraft.id} on:input={(event) => updateDraftField('id', (event.currentTarget as HTMLInputElement).value)} placeholder="canteen" /></label>
									<label><span>{$_('messages.viewer.details_name')}</span><input type="text" value={placeDraft.name} on:input={(event) => updateDraftField('name', (event.currentTarget as HTMLInputElement).value)} placeholder={$_('map.ph_canteen_name')} /></label>
									<label><span>{$_('message_content.building_label')}</span><input type="text" value={placeDraft.building} on:input={(event) => updateDraftField('building', (event.currentTarget as HTMLInputElement).value)} /></label>
									<label><span>{$_('message_content.floor_label')}</span><input type="text" value={placeDraft.floor} on:input={(event) => updateDraftField('floor', (event.currentTarget as HTMLInputElement).value)} /></label>
									<label><span>{$_('map.poi_theme')}</span><select value={placeDraft.poiThemePreset} on:change={(event) => updateDraftField('poiThemePreset', (event.currentTarget as HTMLSelectElement).value)}><option value="classic">{$_('map.theme_classic')}</option><option value="campus">{$_('map.theme_campus')}</option><option value="quest">{$_('map.theme_quest')}</option><option value="terminal">{$_('map.theme_terminal')}</option></select></label>
									<label><span>{$_('map.latitude')}</span><input bind:this={latitudeInput} type="text" value={placeDraft.lat} on:input={(event) => updateDraftField('lat', (event.currentTarget as HTMLInputElement).value)} placeholder="13.7563" /></label>
									<label><span>{$_('map.longitude')}</span><input type="text" value={placeDraft.lon} on:input={(event) => updateDraftField('lon', (event.currentTarget as HTMLInputElement).value)} placeholder="100.5018" /></label>
									<label class="wide"><span>{$_('map.aliases')}</span><input type="text" value={placeDraft.aliases} on:input={(event) => updateDraftField('aliases', (event.currentTarget as HTMLInputElement).value)} placeholder={$_('map.ph_aliases')} /></label>
									<label class="wide"><span>{$_('map.tags')}</span><input type="text" value={placeDraft.tags} on:input={(event) => updateDraftField('tags', (event.currentTarget as HTMLInputElement).value)} placeholder={$_('map.ph_tags')} /></label>
									<label class="wide"><span>{$_('map.model_url')}</span><input type="text" value={placeDraft.modelUrl} on:input={(event) => updateDraftField('modelUrl', (event.currentTarget as HTMLInputElement).value)} placeholder="/uploads/model.glb" /></label>
									<label class="wide"><span>{$_('donation_config.description')}</span><textarea rows="3" value={placeDraft.description} on:input={(event) => updateDraftField('description', (event.currentTarget as HTMLTextAreaElement).value)}></textarea></label>
								</div>
								<div class="draft-meta-note">
									<div><strong>{$_('map.slug_preview')}</strong><span>@{draftPlaceIdPreview}</span></div>
									{#if !placeDraft.name.trim()}
										<div><strong>{$_('map.save_blocked')}</strong><span>{$_('map.save_blocked_hint')}</span></div>
									{:else if draftNeedsMapHint}
										<div><strong>{$_('map.map_hint')}</strong><span>{$_('map.map_hint_text')}</span></div>
									{/if}
									{#if draftValidationIssues.length > 0}
										<div><strong>{$_('map.validation')}</strong><span>{draftValidationIssues[0]}</span></div>
									{/if}
								</div>
								{#if draftValidationIssues.length > 1}
									<div class="state-message error">
										{#each draftValidationIssues.slice(1) as issue}
											<div>{issue}</div>
										{/each}
									</div>
								{/if}

								<div class="detail-card nested-card poi-editor-card">
									<div class="editor-header">
										<h4>{$_('map.map_layers')}</h4>
										<button class="w-btn w-btn--sm" type="button" on:click={addDraftMapLayer}>{$_('map.add_layer')}</button>
									</div>
									<input bind:this={mapUploadInput} class="hidden-input" type="file" accept="image/*" on:change={handleMapUploadChange} />
									{#if placeDraft.mapLayers.length === 0}
										<p class="state-message">{$_('map.no_layers')}</p>
									{:else}
										<div class="poi-editor-list">
											{#each placeDraft.mapLayers as layer, index}
												<div class="poi-editor-item" class:active={selectedDraftLayerIndex === index}>
													<button type="button" class="poi-editor-select" on:click={() => selectDraftMapLayer(index)}>
														<strong>{layer.name || layer.floor || $_('map.layer_n', { values: { n: index + 1 } })}</strong>
														<small>{layer.floor || (layer.imageUrl ? $_('map.custom_art_ready') : $_('map.no_image'))}</small>
													</button>
													<div class="poi-editor-actions">
														<button class="w-btn w-btn--sm" type="button" on:click={() => duplicateDraftMapLayer(index)}>{$_('map.duplicate')}</button>
														<button class="w-btn w-btn--danger w-btn--sm" type="button" on:click={() => removeDraftMapLayer(index)}>{$_('profile_settings.remove')}</button>
													</div>
												</div>
											{/each}
										</div>
									{/if}

									{#if selectedDraftLayer}
										<div class="editor-grid poi-grid">
											<label><span>{$_('map.layer_id')}</span><input type="text" value={selectedDraftLayer.id} on:input={(event) => updateDraftMapLayerField(selectedDraftLayerIndex, 'id', (event.currentTarget as HTMLInputElement).value)} placeholder="floor-1" /></label>
											<label><span>{$_('messages.viewer.details_name')}</span><input type="text" value={selectedDraftLayer.name} on:input={(event) => updateDraftMapLayerField(selectedDraftLayerIndex, 'name', (event.currentTarget as HTMLInputElement).value)} placeholder={$_('map.ph_first_floor')} /></label>
											<label><span>{$_('message_content.floor_label')}</span><input type="text" value={selectedDraftLayer.floor} on:input={(event) => updateDraftMapLayerField(selectedDraftLayerIndex, 'floor', (event.currentTarget as HTMLInputElement).value)} placeholder="1" /></label>
											<label><span>{$_('map.rotation')}</span><input type="text" value={selectedDraftLayer.rotation} on:input={(event) => updateDraftMapLayerField(selectedDraftLayerIndex, 'rotation', (event.currentTarget as HTMLInputElement).value)} placeholder="0" /></label>
											<label class="wide"><span>{$_('map.layer_image_url')}</span><input type="text" value={selectedDraftLayer.imageUrl} on:input={(event) => updateDraftMapLayerField(selectedDraftLayerIndex, 'imageUrl', (event.currentTarget as HTMLInputElement).value)} placeholder="/uploads/map-floor-1.png" /></label>
										</div>

										<div class="upload-row">
											<button class="w-btn w-btn--sm" type="button" on:click={triggerMapUploadPicker} disabled={uploadBusy}>{uploadBusy ? $_('message_content.uploading_ellipsis') : $_('map.upload_layer_art')}</button>
											<button class="w-btn w-btn--sm" type="button" on:click={clearMapImage} disabled={!selectedDraftLayer.imageUrl}>{$_('map.clear_layer_art')}</button>
											<button class="w-btn w-btn--sm" type="button" on:click={syncDraftRotationToView}>{$_('map.use_view_angle')}</button>
										</div>
									{/if}
								</div>

								<div class="detail-card nested-card poi-editor-card">
									<div class="editor-header">
										<h4>{$_('map.poi_editor')}</h4>
										<button class="w-btn w-btn--sm" type="button" on:click={addDraftPoi}>{$_('map.add_poi')}</button>
									</div>
									{#if placeDraft.pois.length === 0}
										<p class="state-message">{$_('map.no_pois')}</p>
									{:else}
										<div class="poi-editor-list">
											{#each placeDraft.pois as poi, index}
												<div class="poi-editor-item" class:active={selectedDraftPoiIndex === index}>
													<button type="button" class="poi-editor-select" on:click={() => (selectedDraftPoiIndex = index)}>
														<strong>{poi.name || $_('map.poi_n', { values: { n: index + 1 } })}</strong>
														<small>{poi.layerId || $_('map.all_layers')} | {poi.x && poi.y ? `${poi.x}, ${poi.y}` : $_('map.unplaced')}</small>
													</button>
													<div class="poi-editor-actions">
														<button class="w-btn w-btn--sm" type="button" on:click={() => startPoiPlacement(index)} disabled={!selectedDraftLayer || !selectedDraftLayer.imageUrl}>{$_('message_content.place_label')}</button>
														<button class="w-btn w-btn--sm" type="button" on:click={() => duplicateDraftPoi(index)}>{$_('map.duplicate')}</button>
														<button class="w-btn w-btn--danger w-btn--sm" type="button" on:click={() => removeDraftPoi(index)}>{$_('profile_settings.remove')}</button>
													</div>
												</div>
											{/each}
										</div>

										{#if selectedDraftPoi}
											<div class="editor-grid poi-grid">
												<label><span>{$_('map.poi_id')}</span><input type="text" value={selectedDraftPoi.id} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'id', (event.currentTarget as HTMLInputElement).value)} /></label>
												<label><span>{$_('messages.viewer.details_name')}</span><input type="text" value={selectedDraftPoi.name} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'name', (event.currentTarget as HTMLInputElement).value)} /></label>
												<label><span>X</span><input type="text" value={selectedDraftPoi.x} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'x', (event.currentTarget as HTMLInputElement).value)} /></label>
												<label><span>Y</span><input type="text" value={selectedDraftPoi.y} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'y', (event.currentTarget as HTMLInputElement).value)} /></label>
												<label><span>{$_('message_content.layer_label')}</span><select value={selectedDraftPoi.layerId} on:change={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'layerId', (event.currentTarget as HTMLSelectElement).value)}><option value="">{$_('map.all_layers_legacy')}</option>{#each placeDraft.mapLayers as layer, index}<option value={layer.id || layer.name || `layer-${index + 1}`}>{layer.name || layer.floor || `Layer ${index + 1}`}</option>{/each}</select></label>
												<label><span>{$_('server_policy.mode')}</span><select value={selectedDraftPoi.renderMode} on:change={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'renderMode', (event.currentTarget as HTMLSelectElement).value)}><option value="label">{$_('map.label')}</option><option value="pin">{$_('panels.pin')}</option><option value="both">{$_('map.both')}</option></select></label>
												<label><span>{$_('settings.appearance.theme')}</span><select value={selectedDraftPoi.themePreset} on:change={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'themePreset', (event.currentTarget as HTMLSelectElement).value)}><option value="">{$_('map.place_default')}</option><option value="classic">{$_('map.theme_classic')}</option><option value="campus">{$_('map.theme_campus')}</option><option value="quest">{$_('map.theme_quest')}</option><option value="terminal">{$_('map.theme_terminal')}</option></select></label>
												<label><span>{$_('map.icon_preset')}</span><select value={selectedDraftPoi.iconPreset} on:change={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'iconPreset', (event.currentTarget as HTMLSelectElement).value)}><option value="pin">{$_('panels.pin')}</option><option value="star">{$_('map.icon_star')}</option><option value="door">{$_('map.icon_door')}</option><option value="food">{$_('map.icon_food')}</option><option value="meeting">{$_('map.icon_meeting')}</option><option value="warning">{$_('map.icon_warning')}</option><option value="vendor">{$_('map.icon_vendor')}</option><option value="boss">{$_('map.icon_boss')}</option><option value="info">{$_('map.icon_info')}</option></select></label>
												<label><span>{$_('map.icon')}</span><input type="text" value={selectedDraftPoi.iconGlyph} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'iconGlyph', (event.currentTarget as HTMLInputElement).value)} placeholder="*" /></label>
												<label><span>{$_('project_modal.color')}</span><input type="color" value={selectedDraftPoi.iconColor || '#78b4ff'} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'iconColor', (event.currentTarget as HTMLInputElement).value)} /></label>
												<label class="wide"><span>{$_('donation_config.description')}</span><textarea rows="2" value={selectedDraftPoi.description} on:input={(event) => updateDraftPoiField(selectedDraftPoiIndex, 'description', (event.currentTarget as HTMLTextAreaElement).value)}></textarea></label>
											</div>
										{/if}
									{/if}
								</div>

								<div class="editor-actions final-actions">
									<button class="w-btn w-btn--sm" type="button" on:click={cancelEditing}>{$_('common.cancel')}</button>
									<button class="w-btn w-btn--sm" type="button" on:click={() => void saveCurrentPlace()} disabled={!canSaveDraft}>{saveBusy ? $_('donation_config.saving') : $_('map.save_place')}</button>
										{#if editorMode === 'edit' && activePlace}
											<button class="w-btn w-btn--danger w-btn--sm" type="button" on:click={() => void deleteCurrentPlaceRecord()} disabled={deleteBusy}>{deleteBusy ? $_('map.deleting') : $_('admin.actions.delete')}</button>
										{/if}
									</div>
								{/if}
							</div>
						{/if}
							</MapViewportDetails>
					</div>
			{:else}
			<MapEmptyStage {isCompactLayout} {canManagePlaces} placesAvailable={$placeRegistryLoaded} placesLoading={loading || $placeRegistryLoading} on:retry={() => void hydrateWorkspace()} on:newPlace={beginNewPlace} />
		{/if}
	</div>
</div>

<style>
	/* The street map is the home: places slide over it from their button. */
	.map-workspace.map-first {
		position: relative;
		display: flex;
	}
	.map-first .map-stage {
		flex: 1;
	}
	.places-toggle {
		display: none;
	}
	.map-first .places-toggle {
		position: absolute;
		inset-block-start: 12px;
		inset-inline-start: 12px;
		z-index: 7;
		display: inline-flex;
		background: var(--w-bg);
	}
	.map-first .places-flyout {
		position: absolute;
		inset-block: 52px 12px;
		inset-inline-start: 12px;
		z-index: 6;
		display: none;
		width: min(320px, calc(100% - 80px));
		overflow: auto;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		box-shadow: var(--w-shadow);
	}
	.map-first .places-flyout.places-open {
		display: block;
	}
	.map-first :global(.map-sidebar) {
		border: 0;
	}
	/* The places button floats over the first corner; the header starts clear of it. */
	.map-first :global(.place-header) {
		padding-inline-start: 140px;
	}
</style>
