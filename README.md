# San Diego surf picker

A daily surf report for San Diego County. It ranks 35 breaks, centered on Mission Beach through La Jolla, for a shortboard at each time of day and explains
the score factor by factor: size, swell direction, swell period, wind and tide.

## How it works

- `index.html`, `engine.js`: the page and the scoring engine. No build step.
- `spots.json`: one profile per break (size range, swell window, tide window, period, facing, kelp, notes). Edit this to tune a break.
- `bathy.json`, `coast.json`: seafloor depth grids for the break maps and the home coast map (GMRT synthesis).
- `tools/refresh.py`: pulls the forecast into `data/`. Standard-library Python.
- `.github/workflows/refresh.yml`: runs the refresh about every three hours and deploys the site to GitHub Pages.

## Run the refresh by hand

    python3 tools/refresh.py spots.json data

## Data sources

Scripps CDIP nearshore wave model, NOAA GFS-Wave, National Weather Service gridded forecast, NOAA CO-OPS tides,
NOAA NDBC buoys, GMRT seafloor synthesis (Ryan et al., 2009).
