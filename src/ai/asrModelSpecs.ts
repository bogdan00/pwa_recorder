import type { OnDeviceAsrModelTier } from '../types/models';

export interface AsrModelSpec {
  readonly tier: OnDeviceAsrModelTier;
  readonly label: string;
  readonly modelId: string;
  readonly wasmDtype: { encoder_model: string; decoder_model_merged: string };
  readonly webgpuDtype: { encoder_model: string; decoder_model_merged: string };
  readonly approxSizeLabel: string;
  readonly description: string;
}

export const ASR_MODEL_SPECS: Readonly<Record<OnDeviceAsrModelTier, AsrModelSpec>> = {
  compact: {
    tier: 'compact',
    label: 'Whisper Tiny',
    modelId: 'onnx-community/whisper-tiny',
    wasmDtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    webgpuDtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
    approxSizeLabel: '~38 MB',
    description:
      'Smallest and fastest download—best for English chapters on older phones.',
  },
  balanced: {
    tier: 'balanced',
    label: 'Whisper Base',
    modelId: 'onnx-community/whisper-base',
    wasmDtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    webgpuDtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
    approxSizeLabel: '~73 MB',
    description:
      'Balanced speed and accuracy across English and multilingual books.',
  },
  accurate: {
    tier: 'accurate',
    label: 'Whisper Small',
    modelId: 'onnx-community/whisper-small',
    wasmDtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    webgpuDtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
    approxSizeLabel: '~237 MB',
    description:
      'Sharper spelling and diacritics for Romanian and other non-English titles.',
  },
  turbo: {
    tier: 'turbo',
    label: 'Whisper Large v3 Turbo',
    modelId: 'onnx-community/whisper-large-v3-turbo',
    wasmDtype: { encoder_model: 'q4', decoder_model_merged: 'q4' },
    webgpuDtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
    approxSizeLabel: '~530 MB',
    description:
      'Highest multilingual accuracy—best on devices with WebGPU acceleration.',
  },
};
