# FireLane vehicle routing profiles

These assets are top-down, north-facing SVG markers with transparent backgrounds.

The dimensions in `profiles.json` are representative routing envelopes collected from public fire-service and procurement documents. They are not a universal specification. Before operational use, replace them with the actual length, width, height, wheelbase, turning radius, and overhang measurements for every vehicle in the participating fire station.

For road-passability calculations, do not treat vehicle width alone as sufficient. Include turning sweep, front/rear overhang, height restrictions, roadside obstacles, measurement error, and a configurable safety margin.

Icon mapping:

- `pump.svg`: pump engine
- `tanker.svg`: water tanker
- `ladder.svg`: aerial ladder truck
- `rescue.svg`: rescue equipment truck
- `chemical.svg`: chemical/foam fire engine
- `ambulance.svg`: 119 ambulance

Primary sources:

- National Fire Agency basic-specification catalog: <https://www.nfa.go.kr/nfa/releaseinformation/0010/0001/>
- Gangwon fire-service architectural review guideline, domestic vehicle dimensions and turning radii: <https://inje119.gwd.go.kr/egf/bp/board/article/download?fileSeq=1222463>
- Current 5-ton rescue-truck procurement envelope: <https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01327034&bidPbancOrd=000&fileSeq=4&fileType=&prcmBsneSeCd=01>
- Current fire-station design example for pump, tanker, and ambulance dimensions: <https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01452564&bidPbancOrd=000&fileSeq=2&fileType=&prcmBsneSeCd=03>
