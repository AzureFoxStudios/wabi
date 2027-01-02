// A server with two full rooms: 300 messages each, every eighth with a picture, answers, code, links and reactions in between.
import { pathToFileURL } from 'node:url';
const at = (path) => import(pathToFileURL(`${process.cwd()}/scripts/${path}`).href);
export const ROOMS = ['general', 'game-night'];
export async function fillRooms(world, count = 300) {
  const who = ['mira', 'nora', 'theo', 'iris', 'sofia', 'amara'].filter((name) => world.people[name]);
  const pictures = {};
  for (const room of ROOMS) pictures[room] = await Promise.all(['storm', 'tower'].map((name) => world.drawing('iris', room, name)));
  const lines = ['ok', 'did anyone try the new build? it eats my whole evening again', 'the boss in the second cave has **two** lives now, and the music changes after the first one. I like it', 'https://example.com/a-long-address/that-goes-on/and-on', '`cargo test` is green here', 'who is in tonight?', 'same', 'I will be there after ten, start without me. Somebody has to take the boat though, last time it was left at the far end of the map and nobody found it for an hour', '```\nlet x = 1;\nlet y = x + 1;\n```', 'ha'];
  for (const room of ROOMS) for (let i = 0; i < count; i++) {
    const name = who[(i >> 1) % who.length], text = `${lines[i % lines.length]} (${i})`;
    await world.say(name, room, text, { files: i % 8 === 5 ? [pictures[room][i % 2]] : [], ...(i % 11 === 7 ? { react: { '1f480': who.slice(0, 2) } } : {}) });
  }
}
