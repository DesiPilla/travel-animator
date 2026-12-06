# Travel Animator

Make animated "where I travelled" globe videos, fully offline and free. No LLMs or paid APIs:
the video is rendered frame by frame in your browser and saved as an MP4.

## Run

```bash
./start.sh        # serves the app at http://localhost:8642 and opens Chrome
```

Use **Chrome or Edge**. Safari can preview, but MP4 export relies on WebCodecs.

## Use

1. Add destinations: type a city ("Marrakech", "Portland, OR") or an airport code ("JFK")
   and pick a match from the list. Only places from the built-in database are accepted,
   so every stop has real coordinates.
2. Optionally set a **label** for each stop, e.g. "The Silk Road 🧵". By default the label is the city name.
3. Between each pair of stops, choose how you travelled: ✈️ flight, 🚆 train, 🚗 car, 🚌 bus or ⛴️ boat.
   - Flights draw a raised arc with a plane that turns to follow the route.
   - Ground and sea legs draw on the surface (dashed for train and boat) with a vehicle badge.
4. Drag a stop by its number badge to reorder (▲/▼ also work). Each stop has a ⏱ stop time
   (blank = the default) and middle stops can be marked **Layover** to pass straight through.
5. Optionally click **📷 Add photos** on a stop (or drop images onto its card). While the video
   stays at that stop, the camera frames the location off-centre and the photos pop up one at a time next to it:
   beside it in landscape videos, below it in vertical ones (square videos pick whichever fits the photos better).
   Each photo is shown for the **Photo time**, and the stop is held long enough to show them all.
   Hover a thumbnail to reorder (‹ ›) or remove (✕) it. Photos are scaled down to 2048 px and stored
   in the browser. **Save trip…** puts them in the JSON file, so the file is all you need to back up.
   Layovers can't have photos. HEIC files from an iPhone need converting to JPEG first; Chrome can't read them.
6. Press ▶ (or Space) to preview, or drag the scrubber. Speed (1×, 1.25×, 1.5×, custom) applies to the export too.
7. Choose a **View**: the 3D **Globe**, or a **Flat map** (Web Mercator) in one of four styles:
   Satellite (same NASA imagery as the globe), Light, Dark or Vintage. The flat map has no edges: a trip that
   keeps heading east wraps continuously around the world (earlier routes come back into view), and the view
   is never wider than one full Earth.
8. Choose a format (square 768/1080, vertical 1080×1920, landscape 1080p),
   then click **Generate video**. The MP4 downloads when it finishes, usually within seconds.

The video shows a rolling odometer per transport mode (bottom-left, two rows high; a third mode starts a second column) and the flags of newly visited
countries grouped by continent (bottom). Layovers don't count as visits, and neither does the
starting country unless **Count starting country** is ticked.
At the end, as the camera pulls back to show the whole trip, the flag strip, odometers and total
distance glide to the centre and grow, arriving with the camera as a closing summary. If the enlarged
flag strip is too wide for the video, it wraps onto extra lines.

Trips are autosaved in the browser. **Save trip… / Load trip…** export and import them as JSON.

## Adding your own places

The city list only includes places with 5,000+ residents. To add a small island, village or
park, add an entry to `data/custom_places.json` and reload the page (no rebuild needed):

```json
{ "name": "Koh Rong", "region": "Sihanoukville", "cc": "KH",
  "lat": 10.6705, "lon": 103.2985, "aliases": ["Kaoh Rong"] }
```

`cc` is the two-letter country code; it sets the flag and country name.
To get coordinates, right-click the spot in Google Maps and click the numbers at the top of the menu to copy them.

## Data (already built)

`setup/build_data.py` downloads and converts the source data:

| What | Source | License |
|---|---|---|
| Earth imagery | NASA Blue Marble (land 24000px + bathymetry) | Public domain |
| Airports (IATA) | OurAirports | Public domain |
| Cities (pop ≥ 5000) | GeoNames | CC-BY 4.0 |
| Country borders | Natural Earth 50m | Public domain |
| Land + lakes (flat map) | Natural Earth 10m | Public domain |

To rebuild: `setup/.venv/bin/python setup/build_data.py`.
Once data is built you can delete `setup/cache/`, which holds the raw downloads.

## Known limitations

- Flights follow the shortest (great-circle) path with a simple latitude rule: they stay below
  72°N / above 58°S. Trans-Pacific routes whose shortest path peaks over the North Pacific or
  Alaska (e.g. Seoul → New York) are held below 58°N, as real flights are. Tune these with
  `FLIGHT_LAT_MAX`, `FLIGHT_LAT_MAX_PACIFIC` and `FLIGHT_LAT_MIN` in `js/animation.js`.
- Ground and sea distances are straight-line ("as the crow flies"). Car, bus, train and boat legs are drawn
  as straight surface lines, not along real roads, rail or sea lanes.
- Close-ups are limited by the 16k Earth texture, about 2.4 km per pixel.
