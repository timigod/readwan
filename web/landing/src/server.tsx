import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { App } from './App';
export { IMAGE, REPO, SITE } from './config';

export const render = () =>
  renderToString(
    <StrictMode>
      <App />
    </StrictMode>,
  );
