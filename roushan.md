# VidSlides run guide

This project is the main VidSlides app. The `downloader/` folder is a separate utility and is not required to run the website itself.

## Main app folders
- `client/` — React frontend
- `server/` — Express API and video processing backend
- `root/` — project scripts for running both together

## Install dependencies
From the project root:

```bash
cd d:\VidSlides
npm install
npm run install:all
```

This installs dependencies for:
- root project
- `client/`
- `server/`

## Start the app
Run this from the project root:

```bash
cd d:\VidSlides
npm run dev
```

This starts both services together:
- Frontend: http://localhost:5173
- Backend: http://localhost:3001

## If you want to start each part separately
### Frontend only
```bash
cd d:\VidSlides\client
npm install
npm run dev
```

### Backend only
```bash
cd d:\VidSlides\server
npm install
npm run dev
```

## Notes
- Ignore the `downloader/` folder unless you specifically want that separate downloader tool.
- The main VidSlides app is the one that runs from the root with `npm run dev`.
- The frontend proxies API requests to the backend at `http://localhost:3001`.
