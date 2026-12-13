// Regenerates the Garmin test fixtures: `node test/fixtures/make-fixtures.js`
// Needs the `yazl` dev dependency (zip writer). The outputs are committed, so tests don't run this.
//
//   run.fit        real FIT activity (running, 3.0 km, 20 min, GPS track) — written with fit-file-parser's encoder
//   ride.fit       same shape but sport=cycling (must be skipped as not a run)
//   run.gpx        Garmin-style GPX track (running)
//   run.tcx        Garmin-style TCX (Sport="Running")
//   xxe.gpx        external-entity (XXE) payload — must be refused
//   laughs.gpx     billion-laughs entity expansion — must be refused
//   export.zip     bulk-export shape: JSON + an inner zip holding run.fit and run.gpx
//   traversal.zip  an entry named ../../evil.gpx — whole zip must be refused
//   many.zip       5,000 tiny entries — over the 2,000-entry cap

const fs = require('fs');
const path = require('path');
const yazl = require('yazl');
const { FitEncoder, FitBaseType: T } = require('fit-file-parser');

const OUT = __dirname;
// eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed names from this script, inside test/fixtures
const write = (name, data) => fs.writeFileSync(path.join(OUT, name), data);

// A straight run due north from Tel Aviv: 0.027° latitude ≈ 3.0 km.
const START = new Date('2026-11-02T06:00:00Z');
const N = 21;
const track = Array.from({ length: N }, (_, i) => ({
  t: new Date(START.getTime() + i * 60000),
  lat: 32.08 + (0.027 * i) / (N - 1),
  lng: 34.78,
  ele: 10 + (i % 5) * 3,
  dist: (3002 * i) / (N - 1),
}));

function fitFile({ sport }) {
  const e = new FitEncoder();
  const ts = (d) => FitEncoder.toFitTimestamp(d);
  const semi = (deg) => Math.round((deg * 2 ** 31) / 180);
  e.writeMessage(0, [
    { number: 0, size: 1, baseType: T.Enum, value: 4 },        // type: activity
    { number: 1, size: 2, baseType: T.Uint16, value: 1 },      // manufacturer: garmin
    { number: 3, size: 4, baseType: T.Uint32z, value: 3333333 },
    { number: 4, size: 4, baseType: T.Uint32, value: ts(START) },
  ]);
  for (const p of track) {
    e.writeMessage(20, [
      { number: 253, size: 4, baseType: T.Uint32, value: ts(p.t) },
      { number: 0, size: 4, baseType: T.Sint32, value: semi(p.lat) },
      { number: 1, size: 4, baseType: T.Sint32, value: semi(p.lng) },
      { number: 2, size: 2, baseType: T.Uint16, value: Math.round((p.ele + 500) * 5) },
      { number: 5, size: 4, baseType: T.Uint32, value: Math.round(p.dist * 100) },
    ], 1);
  }
  e.writeMessage(18, [
    { number: 253, size: 4, baseType: T.Uint32, value: ts(track[N - 1].t) },
    { number: 2, size: 4, baseType: T.Uint32, value: ts(START) },
    { number: 5, size: 1, baseType: T.Enum, value: sport },      // 1 running, 2 cycling
    { number: 6, size: 1, baseType: T.Enum, value: 0 },
    { number: 7, size: 4, baseType: T.Uint32, value: 1200000 },  // elapsed 1200 s
    { number: 8, size: 4, baseType: T.Uint32, value: 1200000 },  // timer 1200 s
    { number: 9, size: 4, baseType: T.Uint32, value: 300200 },   // 3002 m
    { number: 22, size: 2, baseType: T.Uint16, value: 24 },
  ], 2);
  return Buffer.from(e.close());
}

const gpx = (start) => `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="Garmin Connect" version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><time>${start.toISOString()}</time></metadata>
  <trk>
    <name>Tel Aviv Running</name>
    <type>running</type>
    <trkseg>
${track.map((p, i) => `      <trkpt lat="${p.lat.toFixed(7)}" lon="${p.lng}"><ele>${p.ele}</ele><time>${new Date(start.getTime() + i * 60000).toISOString()}</time></trkpt>`).join('\n')}
    </trkseg>
  </trk>
</gpx>
`;

const tcx = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2026-11-04T07:00:00.000Z</Id>
      <Lap StartTime="2026-11-04T07:00:00.000Z">
        <TotalTimeSeconds>1500</TotalTimeSeconds>
        <DistanceMeters>4000</DistanceMeters>
        <Track>
${track.map((p, i) => `          <Trackpoint><Time>${new Date(Date.parse('2026-11-04T07:00:00Z') + i * 75000).toISOString()}</Time><Position><LatitudeDegrees>${p.lat.toFixed(7)}</LatitudeDegrees><LongitudeDegrees>${p.lng}</LongitudeDegrees></Position><AltitudeMeters>${p.ele}</AltitudeMeters></Trackpoint>`).join('\n')}
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>
`;

const xxe = `<?xml version="1.0"?>
<!DOCTYPE gpx [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<gpx version="1.1"><trk><name>&xxe;</name><trkseg>
<trkpt lat="32.08" lon="34.78"><time>2026-11-05T06:00:00Z</time></trkpt>
<trkpt lat="32.09" lon="34.78"><time>2026-11-05T06:10:00Z</time></trkpt>
</trkseg></trk></gpx>
`;

const laughs = `<?xml version="1.0"?>
<!DOCTYPE lolz [
 <!ENTITY lol "lol">
 <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
 <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">
 <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">
]>
<gpx version="1.1"><trk><name>&lol4;</name></trk></gpx>
`;

function zip(entries) {
  return new Promise((resolve, reject) => {
    const z = new yazl.ZipFile();
    for (const [name, data, opts] of entries) z.addBuffer(Buffer.from(data), name, { compress: true, ...opts });
    z.end();
    const chunks = [];
    z.outputStream.on('data', (c) => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
  });
}

(async () => {
  const runFit = fitFile({ sport: 1 });
  write('run.fit', runFit);
  write('ride.fit', fitFile({ sport: 2 }));
  // A second GPX run on another day so a zip import yields two different runs.
  write('run.gpx', gpx(new Date('2026-11-03T06:00:00Z')));
  write('run.tcx', tcx);
  write('xxe.gpx', xxe);
  write('laughs.gpx', laughs);

  const inner = await zip([
    ['12345678901_ACTIVITY.fit', runFit],
    ['12345678902_ACTIVITY.gpx', gpx(new Date('2026-11-03T06:00:00Z'))],
  ]);
  write('export.zip', await zip([
    ['DI_CONNECT/DI-Connect-User/user_profile.json', '{"note":"fixture"}'],
    ['DI_CONNECT/DI-Connect-Uploaded-Files/UploadedFiles_0-_Part1.zip', inner, { compress: false }],
  ]));

  // yazl refuses unsafe names, so write a safe one and patch the bytes (same length).
  let trav = await zip([['aa/aa/evil.gpx', gpx(START)]]);
  trav = Buffer.from(trav.toString('latin1').split('aa/aa/evil.gpx').join('../../evil.gpx'), 'latin1');
  write('traversal.zip', trav);

  write('many.zip', await zip(Array.from({ length: 5000 }, (_, i) => [`f${i}.txt`, '', { compress: false }])));
  console.log('fixtures written to', OUT);
})();
