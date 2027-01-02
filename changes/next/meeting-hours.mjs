export const look = { margin: 2 };
export default async ({ page, open, world }) => {
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	day.setDate(day.getDate() + 1);
	const halves = 7 * 48;
	const can = (...spans) => {
		const bytes = Buffer.alloc(halves / 8);
		for (const [on, from, to] of spans) for (let half = on * 48 + from * 2; half < on * 48 + to * 2; half++) bytes[half >> 3] |= 1 << (half & 7);
		return bytes.toString('base64');
	};
	const room = `/meetings/${world.rooms.general}/questions`;
	const asked = await world.ask(room, 'mira', { operationId: crypto.randomUUID(), title: 'Build the raft', lengthMinutes: 60, showsNames: true, firstMillis: day.getTime(), halves });
	for (const [who, free] of [['mira', can([1, 18, 24], [2, 12, 18], [5, 12, 18])], ['sofia', can([1, 18, 24], [3, 18, 24])], ['nora', can([0, 12, 18], [1, 18, 22], [5, 12, 24])]])
		await world.ask(`${room}/${asked.meetingId}/hours`, who, { free, utcOffsetMinutes: -day.getTimezoneOffset() });
	await open.room('general');
	await page.getByRole('article', { name: 'Build the raft' }).getByRole('button', { name: 'Say when you can' }).click();
	const week = page.getByRole('dialog', { name: 'When can you?' });
	await week.getByRole('radio', { name: 'Parts of the day' }).click();
	await week.getByRole('button', { name: /, Evening/ }).nth(1).click();
	await week.getByRole('button', { name: /, Afternoon/ }).nth(0).click();
	return week.locator('.base-modal__body');
};
