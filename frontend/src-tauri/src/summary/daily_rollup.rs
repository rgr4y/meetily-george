use crate::database::models::DailyRollup;
use crate::database::repositories::daily::DailyRepository;
use crate::database::repositories::setting::SettingsRepository;
use crate::summary::llm_client::{generate_structured_summary, LLMProvider};
use chrono::Utc;
use reqwest::Client;
use serde_json::Value;
use sqlx::SqlitePool;
use std::path::PathBuf;
use tracing::info;
use uuid::Uuid;

pub struct DailyRollupGenerator;

impl DailyRollupGenerator {
    /// Generate a daily rollup for the given date
    pub async fn generate_for_date(
        pool: &SqlitePool,
        date: &str, // YYYY-MM-DD
        app_data_dir: Option<&PathBuf>,
    ) -> Result<DailyRollup, String> {
        info!("Generating daily rollup for date: {}", date);

        // 1. Fetch all meeting summaries for the date
        let meetings = DailyRepository::get_meetings_for_date(pool, date)
            .await
            .map_err(|e| format!("Failed to fetch meetings for date {}: {}", date, e))?;

        if meetings.is_empty() {
            return Err(format!("No meetings found for {}", date));
        }

        info!("Found {} meetings for date: {}", meetings.len(), date);

        // 2. Build the concatenated summaries for the user prompt
        let mut concatenated_sessions = String::new();
        let mut total_duration: f64 = 0.0;

        for (idx, meeting) in meetings.iter().enumerate() {
            let session_label = if idx == 0 { "[SYSTEM]" } else { "[MIC]" };
            concatenated_sessions.push_str(&format!(
                "{} @ {}\n",
                session_label,
                meeting.created_at.split('T').next().unwrap_or(date)
            ));

            if let Some(summary) = &meeting.summary_text {
                concatenated_sessions.push_str(&format!("Summary: {}\n", summary));
            }

            if let Some(kp) = &meeting.key_points {
                concatenated_sessions.push_str(&format!("Key points: {}\n", kp));
            }

            if let Some(ai) = &meeting.action_items {
                concatenated_sessions.push_str(&format!("Action items: {}\n", ai));
            }

            if let Some(dec) = &meeting.decisions {
                concatenated_sessions.push_str(&format!("Decisions: {}\n", dec));
            }

            if let Some(dur) = meeting.duration {
                total_duration += dur;
            }

            concatenated_sessions.push_str("---\n");
        }

        // 3. Get LLM settings
        let settings = SettingsRepository::get_model_config(pool)
            .await
            .map_err(|e| format!("Failed to get LLM settings: {}", e))?
            .ok_or("LLM settings not configured")?;

        let provider = LLMProvider::from_str(&settings.provider)
            .map_err(|e| format!("Invalid LLM provider: {}", e))?;

        let api_key = match provider {
            LLMProvider::OpenAI => settings.openai_api_key.clone(),
            LLMProvider::Claude => settings.anthropic_api_key.clone(),
            LLMProvider::Groq => settings.groq_api_key.clone(),
            LLMProvider::OpenRouter => settings.open_router_api_key.clone(),
            LLMProvider::Ollama => Some("".to_string()), // Ollama doesn't need API key
            LLMProvider::CustomOpenAI => Some("".to_string()), // Custom endpoint
            LLMProvider::BuiltInAI => Some("".to_string()),
        }
        .ok_or("API key not configured for provider")?;

        // 4. Build prompts
        let system_prompt = r#"You are a daily digest generator. Synthesize the following meeting summaries into a cohesive daily digest. Identify cross-meeting themes, aggregate action items, and note any conflicting decisions. Return a JSON object with:
- summary: 2-3 sentence overview
- key_themes: array of themes/topics discussed
- action_items: array of aggregated action items with person and timeline
- decisions: array of key decisions made"#;

        let user_prompt = format!(
            "Today's Date: {}\nNumber of Meetings: {}\nTotal Duration: {:.0} minutes\n\nMeeting Summaries:\n{}",
            date,
            meetings.len(),
            total_duration / 60.0,
            concatenated_sessions
        );

        // 5. Define JSON schema for structured output
        let json_schema = serde_json::json!({
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": "2-3 sentence overview of the day"
                },
                "key_themes": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Cross-meeting themes and topics"
                },
                "action_items": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Aggregated action items with person and timeline"
                },
                "decisions": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Key decisions made across meetings"
                }
            },
            "required": ["summary", "key_themes", "action_items", "decisions"]
        });

        // 6. Call LLM
        let client = Client::new();
        let response = generate_structured_summary(
            &client,
            &provider,
            &settings.model,
            &api_key,
            system_prompt,
            &user_prompt,
            settings.ollama_endpoint.as_deref(),
            settings
                .get_custom_openai_config()
                .as_ref()
                .map(|c| c.endpoint.as_str()),
            Some(2000), // max_tokens
            Some(0.7),  // temperature
            Some(0.9),  // top_p
            app_data_dir,
            None, // cancellation_token
            Some(json_schema),
        )
        .await?;

        // 7. Parse response
        let parsed: Value = serde_json::from_str(&response)
            .map_err(|e| format!("Failed to parse LLM response: {}", e))?;

        let summary = parsed
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or("Unable to generate summary")
            .to_string();

        let key_themes = parsed
            .get("key_themes")
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());

        let action_items = parsed
            .get("action_items")
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());

        let decisions = parsed
            .get("decisions")
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());

        // 8. Create DailyRollup
        let now = Utc::now().to_rfc3339();
        let rollup = DailyRollup {
            id: Uuid::new_v4().to_string(),
            date: date.to_string(),
            summary,
            key_themes: if key_themes != "[]" {
                Some(key_themes)
            } else {
                None
            },
            action_items: if action_items != "[]" {
                Some(action_items)
            } else {
                None
            },
            decisions: if decisions != "[]" {
                Some(decisions)
            } else {
                None
            },
            meeting_count: meetings.len() as i64,
            total_duration_seconds: total_duration,
            created_at: now.clone(),
            updated_at: now,
        };

        // 9. Upsert into database
        DailyRepository::upsert(pool, &rollup)
            .await
            .map_err(|e| format!("Failed to save daily rollup: {}", e))?;

        info!("Successfully generated daily rollup for date: {}", date);
        Ok(rollup)
    }
}
