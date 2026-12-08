import { createRoot } from 'react-dom/client';
import '../styles/fonts.css';
import '../styles/tokens.css';
import './landing.css';
import { Landing } from './Landing';

createRoot(document.getElementById('root')!).render(<Landing />);
