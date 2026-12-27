import { StrictMode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { App } from './App';

const root = document.getElementById('app')!;
const app = (
  <StrictMode>
    <App />
  </StrictMode>
);
// The built page already holds its words. In development it starts empty.
if (root.firstElementChild) hydrateRoot(root, app);
else createRoot(root).render(app);
