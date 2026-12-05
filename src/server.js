const app = require('./app');
const { close } = require('./db');
const { maintainWaitlists, campusTimezone } = require('./routes/participation');

new Intl.DateTimeFormat('en', { timeZone: campusTimezone() });
const port = process.env.PORT || 3000;
const server = app.listen(port, () => console.log('ClubHive backend listening on port ' + port));
let maintaining = false;
async function tick() {
  if (maintaining || !process.env.MONGODB_URI) return;
  maintaining = true;
  try {
    await maintainWaitlists();
  } catch (err) {
    console.error('Waitlist maintenance failed', err.code || err.name);
  } finally {
    maintaining = false;
  }
}
const timer = setInterval(tick, 60000);
timer.unref();
tick();
function stop() {
  clearInterval(timer);
  server.close(close);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
