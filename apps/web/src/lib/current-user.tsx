'use client';

import type { User } from '@keepbox/contracts';
import { createContext, useContext } from 'react';

/** The signed-in user, for components deep in the tree (set by the app shell). */
export const CurrentUserContext = createContext<User | null>(null);

export const useCurrentUser = () => useContext(CurrentUserContext);
