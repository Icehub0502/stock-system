// Sends car photos in the background, outside of any page: a photo starts uploading as soon as it is picked, the
// add-queue form can be saved before the photos are done, and the rest keeps going while staff use other pages.
//
// A photo goes through: preparing (made smaller) → uploading → ready (on the server, in no job yet)
//   → attached to its job, then removed from this list. failed = can be sent again, broken = the file cannot be opened.
// PhotoUploadBar shows what is still on its way; usePhotoUploads() gives pages the list.
import { useSyncExternalStore } from 'react';
import client from '../api/client';
import { prepareCarPhoto } from './resizeImage';

const PREPARE_LANES = 2; // decoding is heavy on memory
const UPLOAD_LANES = 3;
const RETRY_DELAYS_MS = [1000, 3000, 6000];
const STALL_MS = 30000; // no byte went out for this long: give up and try again

let items = []; // in the order they were picked; replaced, never mutated, so React sees the change
let nextId = 1;
const work = new Map(); // id → { file, blob, uploadId, controller, tries } (nothing a page needs to draw)
const attaching = new Set(); // job ids with an attach request running
const doneByJob = new Map(); // job id → photos attached in this round, for the progress text
const listeners = new Set();

function publish(next) {
  items = next;
  listeners.forEach((listener) => listener());
}
const find = (id) => items.find((item) => item.id === id);
const patch = (id, change) => publish(items.map((item) => (item.id === id ? { ...item, ...change } : item)));

function remove(ids) {
  const gone = new Set(ids);
  items.filter((item) => gone.has(item.id)).forEach((item) => {
    work.get(item.id)?.controller?.abort();
    work.delete(item.id);
    if (item.preview) URL.revokeObjectURL(item.preview);
  });
  publish(items.filter((item) => !gone.has(item.id)));
}

// ---------- preparing and uploading ----------

function pump() {
  const count = (status) => items.filter((item) => item.status === status).length;
  let free = PREPARE_LANES - count('preparing');
  let next = items.find((item) => item.status === 'waiting');
  while (free > 0 && next) {
    prepare(next.id);
    free -= 1;
    next = items.find((item) => item.status === 'waiting');
  }
  free = UPLOAD_LANES - count('uploading');
  next = items.find((item) => item.status === 'prepared');
  while (free > 0 && next) {
    upload(next.id);
    free -= 1;
    next = items.find((item) => item.status === 'prepared');
  }
}

async function prepare(id) {
  patch(id, { status: 'preparing' });
  try {
    const { photo, preview } = await prepareCarPhoto(work.get(id).file);
    const job = work.get(id);
    if (!job) return; // removed meanwhile
    job.blob = photo;
    job.file = null;
    patch(id, { status: 'prepared', preview: URL.createObjectURL(preview) });
  } catch (err) {
    if (find(id)) patch(id, { status: 'broken', message: err.message });
  } finally {
    pump();
  }
}

async function upload(id) {
  const job = work.get(id);
  const controller = new AbortController();
  job.controller = controller;
  patch(id, { status: 'uploading', progress: 0, message: '' });
  let stall;
  const restartStallTimer = () => {
    clearTimeout(stall);
    stall = setTimeout(() => controller.abort(), STALL_MS);
  };
  restartStallTimer();
  try {
    const res = await client.post('/jobs/photos', job.blob, {
      headers: { 'Content-Type': 'image/jpeg' },
      signal: controller.signal,
      onUploadProgress: ({ loaded, total }) => {
        restartStallTimer();
        const progress = total ? Math.round((loaded / total) * 20) / 20 : 0; // steps of 5%: fewer redraws
        if (find(id) && find(id).progress !== progress) patch(id, { progress });
      },
    });
    if (!find(id)) return;
    job.uploadId = res.data.upload_id;
    job.tries = 0;
    patch(id, { status: 'ready', progress: 1 });
    attachReady(find(id).jobId);
  } catch (err) {
    if (find(id)) failed(id, err);
  } finally {
    clearTimeout(stall);
    pump();
  }
}

// A lost connection is tried again by itself a few times; after that, or when the server refuses, staff decide.
function failed(id, err) {
  const job = work.get(id);
  const refused = err.response && err.response.status < 500;
  const delay = refused ? undefined : RETRY_DELAYS_MS[job.tries];
  job.tries += 1;
  patch(id, {
    status: delay === undefined ? 'failed' : 'retrying',
    message: err.response?.data?.error || 'ส่งไม่สำเร็จ สัญญาณอินเทอร์เน็ตไม่ดี',
  });
  if (delay !== undefined) {
    setTimeout(() => {
      if (find(id)?.status !== 'retrying') return;
      patch(id, { status: 'prepared' });
      pump();
    }, delay);
  }
}

function retry(ids) {
  const again = new Set(ids);
  const jobs = new Set();
  publish(items.map((item) => {
    if (!again.has(item.id) || item.status !== 'failed') return item;
    const job = work.get(item.id);
    job.tries = 0;
    if (job.uploadId) jobs.add(item.jobId); // only the attach step is left
    return { ...item, status: job.uploadId ? 'ready' : 'prepared', message: '' };
  }));
  pump();
  jobs.forEach(attachReady);
}

// ---------- attaching to a job ----------

// One request at a time per job: photos that finish meanwhile go together in the next one.
async function attachReady(jobId) {
  if (!jobId || attaching.has(jobId)) return;
  const batch = items.filter((item) => item.jobId === jobId && item.status === 'ready');
  if (batch.length === 0) return;
  attaching.add(jobId);
  try {
    const res = await client.post(`/jobs/${jobId}/photos`, {
      photos: batch.map((item) => ({ upload_id: work.get(item.id).uploadId, sort_order: item.sortOrder })),
    });
    finish(batch.map((item) => item.id), jobId, res.data.missing);
  } catch (err) {
    const message = err.response?.data?.error || 'ส่งไม่สำเร็จ สัญญาณอินเทอร์เน็ตไม่ดี';
    const ids = new Set(batch.map((item) => item.id));
    publish(items.map((item) => (ids.has(item.id) ? { ...item, status: 'failed', message } : item)));
  } finally {
    attaching.delete(jobId);
  }
  attachReady(jobId);
}

// The photos are in the job now, except the ones the server no longer has: those are sent again.
function finish(ids, jobId, missing = []) {
  const lost = ids.filter((id) => missing.includes(work.get(id)?.uploadId));
  const done = ids.filter((id) => work.has(id) && !lost.includes(id));
  doneByJob.set(jobId, (doneByJob.get(jobId) || 0) + done.length);
  remove(done);
  lost.forEach((id) => {
    const job = work.get(id);
    job.uploadId = null;
    job.timesLost += 1;
    // sent twice and gone both times: not a photo that merely expired, so stop instead of sending forever
    patch(id, job.timesLost > 1
      ? { status: 'failed', message: 'เซิร์ฟเวอร์ไม่รับรูปนี้' }
      : { status: 'prepared', progress: 0 });
  });
  if (!items.some((item) => item.jobId === jobId)) doneByJob.delete(jobId);
  pump();
}

// ---------- used by the pages ----------

// Starts sending the picked files. With a jobId they are added to that job as they finish, from place startOrder on;
// without one they wait for assignPhotosToJob(). Returns the ids, in the order of the files.
export function addPhotos(files, { jobId = null, startOrder = 0 } = {}) {
  const added = files.map((file, index) => {
    const id = nextId;
    nextId += 1;
    work.set(id, { file, blob: null, uploadId: null, controller: null, tries: 0, timesLost: 0 });
    return {
      id, jobId, sortOrder: jobId ? startOrder + index : null, status: 'waiting', progress: 0, preview: null, message: '',
    };
  });
  publish([...items, ...added]);
  pump();
  return added.map((item) => item.id);
}

export const discardPhotos = remove;
export const retryPhotos = retry;

// Photos already on the server, for the body of POST /jobs. ids = all photos of the car in the order of the form.
export function readyPhotos(ids) {
  return ids
    .map((id, index) => ({ id, item: find(id), sort_order: index }))
    .filter(({ item }) => item?.status === 'ready')
    .map(({ id, sort_order }) => ({ upload_id: work.get(id).uploadId, sort_order }));
}

// The job now exists: sent = what went with it (readyPhotos), missing = upload ids the server could not use.
// The photos still on their way follow by themselves.
export function assignPhotosToJob(jobId, ids, sent, missing) {
  const sentIds = new Set(sent.map((photo) => photo.upload_id));
  const order = new Map(ids.map((id, index) => [id, index]));
  remove(ids.filter((id) => find(id)?.status === 'broken'));
  publish(items.map((item) => (order.has(item.id) ? { ...item, jobId, sortOrder: order.get(item.id) } : item)));
  finish(ids.filter((id) => sentIds.has(work.get(id)?.uploadId)), jobId, missing);
  attachReady(jobId);
}

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const usePhotoUploads = () => useSyncExternalStore(subscribe, () => items);
export const attachedCount = () => [...doneByJob.values()].reduce((sum, n) => sum + n, 0);

// Back online, or back in the app after the phone paused it: send what failed for lack of a connection.
function resume() {
  if (document.visibilityState === 'hidden') return;
  retry(items.filter((item) => item.status === 'failed').map((item) => item.id));
}
window.addEventListener('online', resume);
document.addEventListener('visibilitychange', resume);

// The job is saved but some of its photos are not: ask before the page is closed (where the browser allows it).
window.addEventListener('beforeunload', (e) => {
  if (items.some((item) => item.jobId)) e.preventDefault();
});
