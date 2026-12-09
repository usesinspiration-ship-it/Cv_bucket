import { createContext } from 'react'
import type { User } from 'firebase/auth'

export interface UserProfile {
  uid: string
  email: string
  displayName: string
  photoURL: string
  isAdmin: boolean
  role: string
  hasUnlimitedAccess?: boolean
  status: string
  credits: number
}

export function isUnlimitedUser(profile: UserProfile | null | undefined): boolean {
  if (!profile) return false
  return Boolean(
    profile.hasUnlimitedAccess ||
    profile.isAdmin ||
    profile.role === 'admin' ||
    profile.role === 'internal'
  )
}

export interface AuthContextValue {
  user: User | null
  loading: boolean
  profile: UserProfile | null
  profileLoading: boolean
  configError: string | null
  login: (email: string, password: string) => Promise<void>
  register: (email: string, password: string, name?: string) => Promise<void>
  loginWithGoogle: () => Promise<void>
  logout: () => Promise<void>
  refreshProfile: () => Promise<void>
  updateName: (name: string) => Promise<void>
  setCredits: (credits: number | ((prev: number) => number)) => void
}

export const AuthContext = createContext<AuthContextValue | undefined>(undefined)
