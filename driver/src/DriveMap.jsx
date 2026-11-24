import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { CONFIG } from "./gis.js";
import { addGisLayers, buildStyle, showBuildingNames, showRoute } from "./mapStyle.js";
import { buildingNamePoints } from "./routing.js";
import { bearingOf } from "./guidance.js";

/* 주행 시점. 차량을 화면 아래쪽에 두고 진행 방향이 위를 향하게 본다. */
const DRIVE_CAMERA = { zoom: 18, pitch: 62 };
/* 차량이 놓이는 높이. 지도 위쪽 끝에서 지도 높이의 이 비율만큼 내려온 자리다.
   아래로 둘수록 앞으로 갈 길이 많이 보인다. 아래쪽 남은 시간·거리 칸 바로 위에 오도록 잡았다. */
const VEHICLE_HEIGHT_RATIO = 0.78;
/* 길이 꺾일 때 시점이 도는 빠르기(초당 도). 한 번에 휙 돌지 않게 한다. */
const TURN_DEG_PER_SEC = 120;

/* 차량이 VEHICLE_HEIGHT_RATIO 높이에 오게 하는 지도 여백. 지도는 여백을 뺀 영역의 가운데를 중심으로 삼는다. */
const followPadding = height => ({ top: height * (2 * VEHICLE_HEIGHT_RATIO - 1), bottom: 0, left: 0, right: 0 });

function markerElement(className, html) {
  const element = document.createElement("div");
  element.className = className;
  element.innerHTML = html;
  return element;
}

const VEHICLE_SVG = `<svg viewBox="0 0 48 48" aria-hidden="true">
  <circle cx="24" cy="24" r="22" fill="var(--color-bg-action-primary)" stroke="#fff" stroke-width="3"/>
  <path d="M24 10l11 25-11-6-11 6z" fill="#fff"/></svg>`;
const DESTINATION_SVG = `<svg viewBox="0 0 48 60" aria-hidden="true">
  <path d="M24 58C10 40 4 32 4 22a20 20 0 0 1 40 0c0 10-6 18-20 36z" fill="var(--color-bg-danger)" stroke="#fff" stroke-width="3"/>
  <path d="M24 10c1 6 8 8 8 16a8 8 0 0 1-16 0c0-3 1-5 3-7 0 3 2 4 3 4 1-4-1-8 2-13z" fill="#fff"/></svg>`;

/* data: 팀 GIS 자료, line: 안내할 경로의 좌표 줄, getPosition: 지금 차량 자리({ c, bearing })를 돌려주는 함수.
   line 이 바뀌면 경로선과 표시를 다시 놓는다. 차량 표시와 시점은 화면을 그릴 때마다 getPosition 으로 자리를 물어 따라간다. */
const DriveMap = forwardRef(function DriveMap({ data, line, getPosition, onError }, ref) {
  const container = useRef(null);
  const mapRef = useRef(null);
  /* 시점이 차량을 따라가는 중인지. 손으로 지도를 움직이면 멈추고, 위치 단추를 누르면 다시 따라간다. */
  const following = useRef(true);
  /* 손가락·마우스를 지도에 대고 있는 동안과 휠을 굴린 직후에는 시점을 옮기지 않는다.
     그 사이에 시점을 옮기면 지도가 손의 움직임(밀기·돌리기·확대)을 놓친다. */
  const touching = useRef(false);
  const wheelUntil = useRef(0);
  const getPositionRef = useRef(getPosition);
  getPositionRef.current = getPosition;
  const markers = useRef(null);
  const [ready, setReady] = useState(false);

  useImperativeHandle(ref, () => ({
    action(id) {
      const map = mapRef.current;
      if (!map) return;
      /* 북쪽 보기는 차량 따라가기를 멈춘다(따라가는 동안에는 시점이 진행 방향을 본다). */
      if (id === "north") {
        following.current = false;
        map.easeTo({ bearing: 0 });
      }
      if (id === "locate") {
        following.current = true;
        map.jumpTo(DRIVE_CAMERA);
      }
      /* 따라가는 동안에는 화면을 그릴 때마다 시점을 옮기므로, 확대·축소는 움직임 없이 바로 바꾼다. */
      if (id === "zoomIn") map.jumpTo({ zoom: map.getZoom() + 1 });
      if (id === "zoomOut") map.jumpTo({ zoom: map.getZoom() - 1 });
      if (id === "layers") {
        const hidden = map.getLayoutProperty("bld-3d", "visibility") === "none";
        map.setLayoutProperty("bld-3d", "visibility", hidden ? "visible" : "none");
      }
    },
    /* 새 도로 판정을 지도 색에 반영한다. */
    updateSegments(segments) {
      mapRef.current?.getSource("seg")?.setData(segments);
    },
  }), []);

  useEffect(() => {
    if (!data) return undefined;
    const { view } = data;
    const map = new maplibregl.Map({
      container: container.current,
      style: buildStyle(view),
      center: view.center,
      zoom: DRIVE_CAMERA.zoom,
      pitch: DRIVE_CAMERA.pitch,
      bearing: CONFIG.camera.bearing,
      maxPitch: CONFIG.camera.maxPitch,
      maxBounds: view.maxBounds,
      minZoom: view.minZoom,
      maxZoom: view.maxZoom,
      antialias: true,
      attributionControl: { compact: true },
    });
    mapRef.current = map;
    /* 사람이 직접 지도를 끌거나 돌리면 차량 따라가기를 멈춘다(단추로 한 확대·축소는 계속 따라간다). */
    const stopFollowing = event => { if (event.originalEvent) following.current = false; };
    map.on("dragstart", stopFollowing);
    map.on("rotatestart", stopFollowing);
    map.on("pitchstart", stopFollowing);
    /* 지도를 누르고 있는 동안은 따라가기를 잠깐 쉰다. 밀거나 돌렸으면 위에서 따라가기가 멈추고,
       누르기만 했다 떼면(또는 두 손가락으로 확대만 했으면) 다시 따라간다. */
    const press = () => { touching.current = true; };
    const release = () => { touching.current = false; };
    map.on("mousedown", press);
    map.on("touchstart", press);
    window.addEventListener("mouseup", release);
    window.addEventListener("touchend", release);
    window.addEventListener("touchcancel", release);
    map.on("wheel", () => { wheelUntil.current = performance.now() + 400; });

    /* 배경 타일이 다 올 때까지 기다리지 않는다. 지도 틀이 준비되면 바로 도로와 경로를 올린다. */
    map.once("style.load", () => {
      try {
        if (CONFIG.terrain?.enabled) {
          map.setTerrain({ source: "dem", exaggeration: CONFIG.terrain.exaggeration });
        }
        addGisLayers(map, data);
        setReady(true);
        /* 건물 이름은 팀 코드를 불러온 뒤에 올린다. 못 읽어도 지도와 경로 안내는 그대로 둔다. */
        buildingNamePoints(data)
          .then(points => { if (mapRef.current === map) showBuildingNames(map, points); })
          .catch(error => console.warn("건물 이름을 표시하지 못했습니다.", error));
      } catch (error) {
        onError(`지도를 그리지 못했습니다. ${error.message}`);
      }
    });

    return () => {
      window.removeEventListener("mouseup", release);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
      touching.current = false;
      setReady(false);
      mapRef.current = null;
      markers.current = null;
      map.remove();
    };
  }, [data, onError]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !line) return;
    const { coordinates } = line;
    showRoute(map, coordinates);

    /* 경로가 바뀐 순간의 차량 자리. 처음에는 출발점이고, 주행 중 다시 계산한 경로도 그 자리에서 시작한다. */
    const first = getPositionRef.current?.();
    const start = first?.c || coordinates[0];
    const heading = first?.bearing ?? bearingOf(coordinates[0], coordinates[1]);
    if (!markers.current) {
      markers.current = {
        vehicle: new maplibregl.Marker({ element: markerElement("vehicle-marker", VEHICLE_SVG),
          rotationAlignment: "map", pitchAlignment: "map", opacityWhenCovered: "1" }).setLngLat(start).addTo(map),
        destination: new maplibregl.Marker({ element: markerElement("destination-marker", DESTINATION_SVG),
          anchor: "bottom" }).setLngLat(coordinates.at(-1)).addTo(map),
      };
    }
    markers.current.vehicle.setLngLat(start).setRotation(heading);
    markers.current.destination.setLngLat(coordinates.at(-1));

    following.current = true;
    map.jumpTo({ center: start, bearing: heading, ...DRIVE_CAMERA, padding: followPadding(container.current.clientHeight) });

    /* 창 크기가 바뀌면 차량이 놓이는 높이도 새 크기에 맞춘다. */
    const keepVehicleHeight = () => map.setPadding(followPadding(container.current.clientHeight));
    map.on("resize", keepVehicleHeight);

    /* 화면을 그릴 때마다 차량 표시를 지금 자리로 옮기고, 따라가는 중이면 시점도 같이 옮긴다.
       확대 정도와 기울기는 건드리지 않는다. 길이 꺾이면 시점은 정해 둔 빠르기로 천천히 돈다. */
    let frame = 0;
    let last = performance.now();
    let cameraBearing = heading;
    const step = now => {
      frame = requestAnimationFrame(step);
      const seconds = Math.min((now - last) / 1000, 1);
      last = now;
      const position = getPositionRef.current?.();
      if (!position) return;
      markers.current.vehicle.setLngLat(position.c).setRotation(position.bearing);
      if (!following.current || touching.current || now < wheelUntil.current) { cameraBearing = map.getBearing(); return; }
      const turn = ((position.bearing - cameraBearing + 540) % 360) - 180;
      const limit = TURN_DEG_PER_SEC * seconds;
      cameraBearing += Math.max(-limit, Math.min(limit, turn));
      map.jumpTo({ center: position.c, bearing: cameraBearing });
    };
    frame = requestAnimationFrame(step);

    return () => {
      cancelAnimationFrame(frame);
      map.off("resize", keepVehicleHeight);
    };
  }, [ready, line]);

  return <div ref={container} className="drive-map" />;
});

export default DriveMap;
