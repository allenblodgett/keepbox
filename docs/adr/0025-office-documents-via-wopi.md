# ADR-0025: Office documents through a WOPI office server

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-5, CLOUD-27 (evaluation), CLOUD-28, CLOUD-29
- **Supersedes:** the editor-engine part of ADR-0010

## Context

People expect to open and edit Word, Excel, PowerPoint and OpenDocument files in the browser, together, without losing formatting. CLOUD-27 compared native web editors with office servers (November 2026):

| Option                                                                    | License                                                 | Collaboration                                                                              | Office fidelity           | Cost to run                     |
| ------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------- | ------------------------------- |
| Tiptap + Yjs + Hocuspocus (text)                                          | MIT (Pro extensions are commercial)                     | Yes (CRDT)                                                                                 | Low: conversion only      | Light                           |
| Univer (sheets, docs)                                                     | Apache-2.0 core                                         | **Paid**: collaboration, XLSX/DOCX import/export and charts are in Univer Pro / Server SDK | Paid                      | Light                           |
| Collabora Online / CODE (LibreOffice)                                     | MPL-2.0                                                 | Yes                                                                                        | High (DOCX/XLSX/PPTX/ODF) | ~1–2 GB RAM, separate service   |
| ONLYOFFICE Docs CE                                                        | AGPL-3.0 (9.4 reportedly dropped the 20-connection cap) | Yes                                                                                        | Very high for OOXML       | Separate service                |
| Euro-Office (Nextcloud-led coalition, from ONLYOFFICE's code, March 2026) | AGPL-3.0                                                | Yes                                                                                        | As ONLYOFFICE             | Separate service; young project |

A native stack would mean building our own spreadsheet collaboration (Univer's is paid) and accepting weak Office fidelity. Allen chose the office-server route.

## Decision

**Keepbox is a WOPI host; editing happens in an office server.**

- Keepbox implements the WOPI protocol (CheckFileInfo, GetFile, PutFile, Lock/Unlock/RefreshLock/GetLock, PutRelativeFile, RenameFile) on top of the Files service. Saves become new file versions, and locks are honoured, so Files, sync and WebDAV stay consistent.
- Any WOPI office server works. Administrators connect one in **Admin → Office**: its URL, checked through its WOPI discovery document. Collabora Online/CODE is the reference for development and tests; ONLYOFFICE and Euro-Office are supported through WOPI as well.
- Access tokens are short-lived and scoped to one file and one user (or one share link). They carry that person's role, so the office server can only read or write what the person could (ADR-0008). Every save and lock is attributed and audited.
- Proof keys from the discovery document are verified when the server publishes them, so only the configured office server can call the WOPI endpoints.
- Opening an Office file in Files (or a share link that allows it) shows the editor full-screen in Keepbox, with Keepbox's own header: name, share, close.
- "New document / spreadsheet / presentation" creates an empty ODF or OOXML file from a bundled blank template, then opens it.
- Spreadsheets and presentations are covered by the same path: there is no separate engine.

**Bundled by default** (Allen, 2026-11-19). Collabora CODE ships with Keepbox as a service in the Compose topology (ADR-0011), so documents work out of the box.

- Keepbox connects it at start-up from `OFFICE_URL` (and `OFFICE_DISCOVERY_URL`, `OFFICE_WOPI_URL`), retrying while it boots.
- This setup is recorded as `source = installation`. An administrator's own choice in Admin → Office (`source = admin`) is never overwritten.
- In production, the reverse proxy serves the office server on Keepbox's own domain:
  - Caddy sends `/browser/*`, `/hosting/*` and `/cool/*` to `office:9980`.
  - So `OFFICE_URL` equals `PUBLIC_URL`: no extra domain, certificate or frame-ancestor setup.
  - `OFFICE_DISCOVERY_URL=http://office:9980` and `OFFICE_WOPI_URL=http://api:4000`.
  - CODE runs with `aliasgroup1=http://api:4000`, `server_name=<public host>` and `ssl.termination=true`.
  - The production Compose file and images arrive with CLOUD-8.

## Consequences

- CODE suits homes and small teams; Collabora recommends its supported product for larger organisations. Those installations can switch to Collabora Online, ONLYOFFICE or Euro-Office in Admin → Office.

- Best Office fidelity and real-time co-editing without building editors. One more service for self-hosters, made optional: without an office server, Office files still preview (via renditions) and download.
- The `documents` schema's role shrinks: documents are ordinary files. It may be removed or reused for metadata such as templates and recent documents.
- The `collab` process reserved in ADR-0010 is no longer needed for documents. It stays reserved for other realtime features (CLOUD-6).
- Office servers need to reach Keepbox's WOPI endpoints, and browsers need to reach the office server. The deployment guide (ADR-0011) gains an office-server section, including the shared hostname or CORS/CSP frame settings.
