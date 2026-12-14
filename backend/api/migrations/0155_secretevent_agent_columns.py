# Alone in its migration, so the secret log's lock is held for these statements only.

import django.db.models.deletion
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('api', '0154_agenttoken_created_by_set_null'),
    ]

    operations = [
        migrations.AddField(
            model_name='secretevent',
            name='agent',
            field=models.ForeignKey(blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.SET_NULL, related_name='secret_events', to='api.agent'),
        ),
        migrations.AddField(
            model_name='secretevent',
            name='agent_token',
            field=models.ForeignKey(blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.SET_NULL, related_name='secret_events', to='api.agenttoken'),
        ),
        migrations.AddField(
            model_name='secretevent',
            name='agent_workflow',
            field=models.ForeignKey(blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.SET_NULL, related_name='secret_events', to='api.agentworkflow'),
        ),
    ]
