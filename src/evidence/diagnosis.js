// Compatibility entry point for the second-generation diagnostic assessment:
// quality/basis frame codec plus the verdict classification. The canonical
// implementations live in ./frame.js and ./verdict.js.
export {
  FRAME_ABI_LEGACY,
  FRAME_ABI_NEXT,
  QUALITY_LABELS,
  DIAGNOSTIC_BASES,
  LEGACY_DIAGNOSTIC_BASIS,
  basisLabel,
  readFrameAbi,
  decodeFrame,
} from './frame.js';
export {
  POLICY_LEGACY,
  POLICY_NEXT,
  checkSite,
  validateCapture,
  evaluateDiagnostic,
  assess,
  assessLegacy,
  assessNext,
} from './verdict.js';
