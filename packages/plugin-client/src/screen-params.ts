/** Screen params host bridge (types + context only, Fast Refresh friendly). */
import { createContext, useContext } from 'react'
import type { ScreenParamsScope } from '@helmx/protocol/browser'

export const ScreenParamsContext = createContext<ScreenParamsScope | null>(null)
export const useScreenParams = (): ScreenParamsScope | null => useContext(ScreenParamsContext)
