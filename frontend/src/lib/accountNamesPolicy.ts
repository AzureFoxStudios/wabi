/** The owner's setting for look-alike names (`account_names`). Only a stored `false` relaxes it. */
import { activeOwnerPolicy } from './ownerPolicyStore';

export const onlyExactCopiesRefused = (config: Record<string, unknown>): boolean => config.refuseLookAlikes === false;

export const accountNamesPolicy = activeOwnerPolicy('account_names', 'account-names-updated', onlyExactCopiesRefused);
