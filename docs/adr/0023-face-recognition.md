# ADR-0023: Face recognition (People)

- **Status:** Accepted
- **Date:** 2026-11-19
- **Planner:** CLOUD-44

## Context

People expect a photo library to find the people in their pictures and let them name and browse them (Google Photos, Apple Photos, Lightroom, Immich). Faces are biometric data, which the GDPR (Article 9) and laws such as Illinois' BIPA treat as sensitive. Keepbox is self-hosted, so the processing must happen on the server, with open models, and only with consent.

## Decision

**Models.** YuNet (`face_detection_yunet_2023mar`, MIT) finds faces and five landmarks. SFace (`face_recognition_sface_2021dec`, Apache-2.0) turns each aligned face into a 128-number vector. Both come from OpenCV's model zoo, run with onnxruntime-node on one thread, and are fetched by `pnpm models:fetch`, pinned by SHA-256 (the same pins ocis-gallery uses). They are not committed.

**Matching OpenCV.** The thresholds come from ocis-gallery, which runs OpenCV. Keepbox reimplements OpenCV's YuNet decoding, NMS and SFace `alignCrop`, and works at a 1024 px long edge. YuNet's ONNX input is fixed at 640×640, so each face is detected a second time through a 640×640 window at full 1024 px scale for precise landmarks. Checked on a real set of 16 photos of 3 people: vectors match OpenCV's at a median similarity of 0.98, and grouping is identical.

**Grouping** (ocis-gallery's production rules):

- **Average linkage, never centroids.** A face joins a person when its average similarity to all their faces is ≥ 0.45, or ≥ 0.50 for named people. Centroid matching chained 18 people together.
- **New people.** A new person needs ≥ 5 faces and isn't formed from faces that would rather join someone who exists.
- **Leftovers** join at ≥ 0.42 only with a 0.05 margin over the runner-up.
- **People's edits always win.**
  - Named or confirmed faces are locked.
  - "Not them" is remembered for good.
  - Naming someone after an existing name merges the two.

**"Is this …?"** (Lightroom-style): faces and unnamed groups whose best match is a named person, at 0.36 or more but below automatic joining, are asked about. Yes assigns and locks. No records "not them". Skip asks later.

**Consent and privacy.**

- Off by default at two levels: an administrator allows it for the installation, and a library's owners turn it on for that library.
- Turning it off at either level deletes every face and person it covers.
- Each switch is in the audit log.
- Row-level security: only the worker writes faces, editors organise people, owners switch it on and off, and a library's members alone can see its people.

**Pipeline.** A separate, single-file `faces` queue keeps face work from delaying previews:

- An item is analysed from its preview (or a video's poster) once previews exist.
- Switching a library on scans existing items in batches of 500.
- Regrouping is debounced per library: a run is skipped if one has already run since the event.

## Consequences

- Clustering new faces is O(n²) memory and up to O(n³) time, so it is capped at 3,000 unassigned faces per run. Faces already assigned are matched incrementally. Very large libraries will need an approximate index (pgvector HNSW is already on the embedding column) before clustering more at once.
- Re-running detection replaces only unlocked faces, so confirmations survive.
- **Licensing caveat:** SFace's weights are Apache-2.0, but the datasets it was trained on carry their own terms. That needs a lawyer's review before Keepbox sells commercial support.
- The pgvector extension must be created once per database by a superuser (`CREATE EXTENSION vector`); the migration only checks it.
