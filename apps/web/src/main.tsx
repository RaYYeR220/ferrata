import { createRoot } from 'react-dom/client';
import './styles/fonts.css';
import './styles/tokens.css';
import './styles/app.css';
import { Workbench } from './app/Workbench';

// No StrictMode: its doubled effects would boot two engines (two workers, two seed loads).
createRoot(document.getElementById('root')!).render(<Workbench />);
