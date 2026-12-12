import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

/** 地址里带 `?name=1` 进来时做一次 action，并把它从地址里删掉：刷新或返回不会再来一遍。 */
export function useOneShotParam(name: string, action: () => void) {
  const { pathname, search, hash, key } = useLocation();
  const navigate = useNavigate();
  const usedKey = useRef<string>();
  const latest = useRef(action);
  latest.current = action;
  useEffect(() => {
    const params = new URLSearchParams(search);
    if (params.get(name) !== '1' || usedKey.current === key) return;
    usedKey.current = key;
    params.delete(name);
    const rest = params.toString();
    navigate({ pathname, search: rest && `?${rest}`, hash }, { replace: true });
    latest.current();
  }, [name, pathname, search, hash, key, navigate]);
}
