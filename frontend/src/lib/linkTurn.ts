/**
 * Whose turn it is among the links somebody pressed, wherever they were: in a message, a notification or
 * the address of the page. One that is still looking for its place gives way to the next.
 */
let turn = 0;
export const nextLink = (): number => ++turn;
export const latestLink = (): number => turn;
