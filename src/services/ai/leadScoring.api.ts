import axios from 'axios';
import type { LeadAiRecommendation } from '../../generated/prisma';

export interface AIModelInput {
  Lead_Source: string;
  Occupation: string;
  Study_Purpose: string;
  Course_Interested: string;
  preferred_start?: string;
  self_reported_channel?: string;
  Call_Attempt_Count: number;
  Last_Engagement_Status: string;
  Days_Since_Created: number;
  Answered_Call_Count: number;
  Activity_Count_7d: number;
  Days_Since_Last_Activity: number | null;
  Has_Contact_Activity?: boolean;
}
export interface AIModelResponse {
  model_version: string;
  api_contract_version: 'lead_scoring_3';
  score_type: 'public_dataset_model_score' | 'crm_conversion_probability';
  prediction_horizon_days: number | null;
  scoring_stage: 'initial' | 'post_contact';
  assessment_basis: 'profile_only' | 'response_pending' | 'profile_and_response' | 'crm_history';
  active_features: string[];
  probability: number;
  conversion_probability: number;
  probability_score: number;
  prediction: 'Converted' | 'Not Converted';
  recommendation: LeadAiRecommendation;
  explanation: { positive_factors: string[]; negative_factors: string[] };
  explanation_status?: string;
}

const ENROLLMENT_FIELDS = ['course_interest', 'preferred_start', 'study_goal', 'self_reported_channel', 'crm_lead_source', 'current_occupation'];

/** Request body of the AI service's /explain-lead-v3 (extra fields are rejected there). */
export interface EnrollmentProfileInput {
  course_interest?: string;
  preferred_start?: string;
  self_reported_channel?: string;
  study_goal?: string;
  crm_lead_source?: string;
  current_occupation?: string;
  has_contact_activity: boolean;
}

// CRM snapshots use 'unknown' for missing values; omit them so the model skips the field.
export function toEnrollmentProfile(input: AIModelInput): EnrollmentProfileInput {
  const known = (value?: string) => (value && value !== 'unknown' ? value : undefined);
  return {
    preferred_start: known(input.preferred_start), self_reported_channel: known(input.self_reported_channel),
    course_interest: known(input.Course_Interested), study_goal: known(input.Study_Purpose),
    crm_lead_source: known(input.Lead_Source), current_occupation: known(input.Occupation),
    has_contact_activity: input.Has_Contact_Activity ?? false,
  };
}

export function validLeadResponse(value: any): value is AIModelResponse {
  if (!value || value.api_contract_version !== 'lead_scoring_3') return false;
  const source = value.model_version === 'lead_enrollment_lr_6' && value.score_type === 'public_dataset_model_score' && value.prediction_horizon_days === null;
  const crm = value.model_version === 'lead_crm_snapshot_rf_1' && value.score_type === 'crm_conversion_probability' && value.prediction_horizon_days === 30;
  if (!source && !crm) return false;
  if (!['initial', 'post_contact'].includes(value.scoring_stage) || !Array.isArray(value.active_features)) return false;
  if (source) {
    // The six-field ranker scores the profile only; it must report at least one known field.
    if (value.assessment_basis !== 'profile_only' || !value.active_features.length ||
        !value.active_features.every((feature: unknown) => typeof feature === 'string' && ENROLLMENT_FIELDS.includes(feature))) return false;
  } else if (value.scoring_stage !== 'post_contact' || value.assessment_basis !== 'crm_history') return false;
  const p = value.conversion_probability;
  if (!Number.isFinite(p) || p < 0 || p > 1 || value.probability !== p) return false;
  if (!Number.isFinite(value.probability_score) || Math.abs(value.probability_score - p * 100) > .005001) return false;
  if (value.prediction !== (p >= .5 ? 'Converted' : 'Not Converted')) return false;
  const recommendation = p >= .8 ? 'HOT_LEAD' : p >= .5 ? 'WARM_LEAD' : 'COLD_LEAD';
  if (value.recommendation !== recommendation) return false;
  return ['positive_factors', 'negative_factors'].every(key =>
    Array.isArray(value.explanation?.[key]) && value.explanation[key].every((item: unknown) => typeof item === 'string'));
}

export class LeadScoringApi {
  private readonly AI_URL = process.env.AI_LEAD_SCORING_URL || 'http://127.0.0.1:8000/explain-lead-v3';
  async fetchAiPrediction(payload: AIModelInput): Promise<AIModelResponse | null> {
    try {
      const response = await axios.post<unknown>(this.AI_URL, toEnrollmentProfile(payload), { timeout: 10000 });
      if (!validLeadResponse(response.data)) throw new Error('Invalid or outdated lead AI response');
      if (payload.Has_Contact_Activity !== undefined && response.data.scoring_stage !== (payload.Has_Contact_Activity ? 'post_contact' : 'initial')) {
        throw new Error('AI scoring stage does not match observed contact history');
      }
      return response.data;
    } catch (error: any) {
      console.error('[LeadScoringApi]', error.message);
      // No synthetic zero: rule-based care remains available without a model.
      return null;
    }
  }
}
export const leadScoringApi = new LeadScoringApi();
