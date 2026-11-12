import datetime
import hashlib
import json
import math
from pathlib import Path

import shapely
from shapely.geometry import LineString, Polygon
from shapely.ops import unary_union

ROOT=Path(r"C:/Users/aica_/AppData/Local/Temp/firelane-facade-20261112-dev")
OUT=Path(__file__).parent
source_paths=["scene3d/gis/generated/site.json","scene3d/gis/generated/expansion.json","scene3d/vehicles/profile.json","docs/CONNECT.md","docs/PRD.md","outputs/07_검증계획서.md"]
sources=[{"path":str(ROOT/p),"sha256":hashlib.sha256((ROOT/p).read_bytes()).hexdigest()} for p in source_paths]
site=json.loads((ROOT/source_paths[0]).read_text(encoding="utf-8"))
exp=json.loads((ROOT/source_paths[1]).read_text(encoding="utf-8"))
roads={r["id"]:r for r in site["roads"]+exp["roads"]}
profile=json.loads((ROOT/source_paths[2]).read_text(encoding="utf-8"))
L=profile["dimensions_m"]["length"]; W=profile["dimensions_m"]["mirror_width"]
rows=[]
for key,rid,ratio,offset in [("road56-blocked","DM-193325-283628-1GLE",.5,90),("road54-terminal-blocked","DM-193327-283490-U9HZ",.7,0)]:
    r=roads[rid]; a,b=r["points"]; length=math.dist(a,b)
    u=[(b[i]-a[i])/length for i in range(2)]; n=[u[1],-u[0]]
    c=[a[i]+(b[i]-a[i])*ratio for i in range(2)]
    h=math.atan2(u[0],u[1])+math.radians(offset)
    f=[math.sin(h),math.cos(h)]; side=[math.cos(h),-math.sin(h)]
    corners=[[c[i]+j*L/2*f[i]+k*W/2*side[i] for i in range(2)] for j,k in [(-1,-1),(-1,1),(1,1),(1,-1)]]
    car=Polygon(corners)
    road=unary_union([Polygon(x[0],x[1:]) for x in r["width_display"]["polygons"]])
    station=lambda x, a=a, u=u: sum((x[i]-a[i])*u[i] for i in range(2))
    lateral=lambda x, c=c, n=n: sum((x[i]-c[i])*n[i] for i in range(2))
    line=LineString([[c[i]-20*n[i] for i in range(2)],[c[i]+20*n[i] for i in range(2)]])
    road_section=line.intersection(road); blocked=line.intersection(car)
    free=road_section.difference(car)
    free_parts=sorted([g for g in getattr(free,"geoms",[free]) if g.geom_type=="LineString"],key=lambda g:lateral(g.centroid.coords[0]))
    s=[station(p) for p in corners]; station_range=[min(s),max(s)]
    slab=Polygon([[a[i]+t*u[i]+d*n[i] for i in range(2)] for t,d in [(min(s),-20),(min(s),20),(max(s),20),(max(s),-20)]])
    corridor=road.intersection(slab)
    overlaps=[]
    for otherid,other in roads.items():
        if otherid==rid: continue
        for rings in other.get("width_display",{}).get("polygons",[]):
            intersection=Polygon(rings[0],rings[1:]).intersection(corridor)
            if intersection.area>1e-10: overlaps.append({"road_id":otherid,"area_m2":intersection.area})
    sample_sections=[]
    for fraction in [.000001,.25,.5,.75,.999999]:
        t=min(s)+(max(s)-min(s))*fraction
        q=[a[i]+t*u[i] for i in range(2)]
        section=LineString([[q[i]-20*n[i] for i in range(2)],[q[i]+20*n[i] for i in range(2)]])
        available=section.intersection(road).difference(car)
        parts=sorted([g.length for g in getattr(available,"geoms",[available]) if g.geom_type=="LineString"])
        sample_sections.append({"fraction_within_obstacle_longitudinal_range":fraction,"station_m":t,"free_widths_m":parts})
    rows.append({"case":key,"road_id":rid,"center_m":c,"heading_deg":math.degrees(h),"road_points":r["points"],"straight_centerline_point_count":len(r["points"]),"road_length_m":length,"road_forward_unit":u,"cross_section_right_unit":n,"vehicle_corners_m":corners,"vehicle_inside_target_polygon":road.covers(car),"target_road_polygon_valid":road.is_valid,"vehicle_polygon_valid":car.is_valid,"minimum_distance_vehicle_to_road_boundary_m":road.boundary.distance(car),"road_attribute_width_m":r["width_display"]["width_m"],"actual_polygon_section_width_m":road_section.length,"occupied_section_width_m":blocked.length,"road_section_endpoints_m":list(road_section.coords),"occupied_section_endpoints_m":list(blocked.coords),"left_and_right_free_widths_m":[p.length for p in free_parts],"largest_contiguous_gap_at_central_section_m":max(p.length for p in free_parts),"obstacle_longitudinal_station_range_m":station_range,"other_road_area_overlaps_in_obstacle_corridor":overlaps,"interior_section_crosschecks":sample_sections})
result={"kind":"independent_geometry_input_audit","experiment":"EXP-20261112-05","created_at_utc":datetime.datetime.now(datetime.UTC).isoformat(),"snapshot_commit":"1c20c7f729f8445886e8a31bc1c7029dc57492e1","engine":"independent Python math + Shapely/GEOS line-polygon intersections; no product width estimator or AI imported","shapely_version":shapely.__version__,"source_sha256":sources,"normal_scene":{"placements":0,"status":"empty-road diagnostic; not obstacle-width KPI or full-route passability proof"},"scene_count":3,"directions_per_scene":2,"planned_images":6,"geometry_basis":"one straight target road polygon and mirrored-width oriented rectangular vehicle envelope","cases":rows,"numeric_notes":["Generated road coordinates are rounded to millimetres; actual polygon cross section can differ from width_m by below 1 mm.","Polygon vertex stations are susceptible to binary-float near-collinearity. Five strictly interior stations are also reported; these are geometry crosschecks, not full image ROI validation.","The audit does not import prepare346.mjs or its intersection routines. It independently derives the final registered placements from road endpoints, ratios, and profile dimensions."],"limitations":["Not a real field measurement; GIS-derived render geometry shares the GIS scale.","OBB includes mirror maximum width at every length station; it is not the detailed mesh silhouette or a physical truck swept-path test.","No render visibility/occlusion, AI width accuracy, road colors, GIS routes, server upload, or second-PC replay was executed by this audit.","For general rotated/multiple-obstacle/curved roads, one central section or sum of separated gaps is not sufficient. The current two cases are axis-aligned to their isolated straight road sections.","Only two target road geometries are audited; no unmeasured route edge is assigned green."]}
output=OUT/"independent-geometry-audit.json"
if output.exists(): raise SystemExit("Refusing to overwrite audit result")
output.write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
print(json.dumps({"audit":str(output),"cases":[{"id":r["case"],"width":r["largest_contiguous_gap_at_central_section_m"],"inside":r["vehicle_inside_target_polygon"],"other_road_overlap_count":len(r["other_road_area_overlaps_in_obstacle_corridor"])} for r in rows]},ensure_ascii=True))
