/** What to say when this computer could not be registered: 409 means another account holds its key. */
export function tailcatRegisterErrorKey(status: number | undefined): 'tail.err_key_held' | 'tail.err_register' {
	return status === 409 ? 'tail.err_key_held' : 'tail.err_register';
}
