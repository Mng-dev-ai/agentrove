import { useState, useRef, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

export function useInitialPrompt() {
  const location = useLocation();
  const navigate = useNavigate();
  const [initialPrompt, setInitialPrompt] = useState<string | null>(null);
  const [initialPromptSent, setInitialPromptSent] = useState(false);

  const initialPromptFromRoute = useMemo(() => {
    const state = location.state as { initialPrompt?: string } | null;
    const queryParamPrompt = new URLSearchParams(location.search).get('initialPrompt');
    return state?.initialPrompt ?? queryParamPrompt ?? null;
  }, [location.state, location.search]);

  const prevRoutePromptRef = useRef(initialPromptFromRoute);
  if (prevRoutePromptRef.current !== initialPromptFromRoute) {
    prevRoutePromptRef.current = initialPromptFromRoute;
    if (initialPromptFromRoute) {
      setInitialPrompt(initialPromptFromRoute);
    }
  }

  const consumeRoutePrompt = () => {
    const params = new URLSearchParams(location.search);
    params.delete('initialPrompt');
    navigate({ ...location, search: params.toString() }, { replace: true, state: null });
  };

  return {
    initialPrompt,
    setInitialPrompt,
    initialPromptSent,
    setInitialPromptSent,
    initialPromptFromRoute,
    consumeRoutePrompt,
  };
}
