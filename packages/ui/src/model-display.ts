import { createContext, useContext } from 'react'
import { formatModelDisplay, type ModelDisplayResolver } from '@helmx/protocol/browser'

export const ModelDisplayContext = createContext<ModelDisplayResolver>(formatModelDisplay)
export const useModelDisplay = (): ModelDisplayResolver => useContext(ModelDisplayContext)
