import { runReviews } from '../../lib/run.mjs';

// « Review en attente » : a new scan of the library every 12 hours, worked through
// 20 seconds at a time; runs in between with nothing to do only read one blob.
export default async () => {
    const r = await runReviews();
    console.log(JSON.stringify({ queue: r.queue.length, items: Object.keys(r.items).length, error: r.error }));
};

export const config = { schedule: '*/30 * * * *' };
