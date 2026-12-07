# The Big Year — Deployable Collaborative Annual Calendar

A clean, cozy, responsive **"Big Ass Calendar"** web app in two synchronized editions — **Clean Planner** (`/`) and **Cozy Desk** (`/desk`) — with zero external npm dependencies and built-in live calendar sharing.

---

## Quick Start

```bash
npm start
```

Open `/` for the **Clean Planner** or `/desk` for the **Cozy Desk Edition**.

### Environment Variables (`.env.example`)
- `PORT=3000` — HTTP port
- `DATA_DIR=./data` — Persistent directory for shared calendar JSON files
- `MAX_MEMBERS_PER_CALENDAR=12` — Maximum collaborators per shared calendar

---

## Sharing & Live Collaboration

Click **Share** in the top bar of either edition:

1. **Create Shared Calendar**: Generates a private shareable link (`/c/<id>` or `/desk/c/<id>`) for up to **12 collaborators** (configurable via `MAX_MEMBERS_PER_CALENDAR`).
2. **Collaborator Link vs. View-Only Link**:
   - **Collaborator Link**: Friends/family can join, add plans, draw, stick Post-its, and sync changes live via Server-Sent Events (`/api/calendars/:id/events`).
   - **View-Only Link (`?ro=<token>`)**: Anyone can view the calendar without taking up a collaborator slot.
3. **Leave Shared Calendar**: Keep a local copy in `localStorage` anytime and free up your collaborator slot.

---

## Deployment

### Docker
```bash
docker build -t the-big-year .
docker run -p 3000:3000 -v big-year-data:/app/data the-big-year
```

### Render / Railway / Fly.io
- Included `render.yaml` (`node server.js`, health check at `/healthz`).
- Mount a persistent volume to `DATA_DIR` so shared calendars survive restarts.

---

## Testing

```bash
npm test
```

Runs static checks on `public/index.html` and `public/cozy-desk.html` plus end-to-end API, collaborator limit, read-only redaction, optimistic concurrency (`409`), and live SSE broadcast tests.
