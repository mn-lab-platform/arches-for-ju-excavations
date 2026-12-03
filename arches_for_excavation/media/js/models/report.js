import ko from 'knockout';
import arches from 'arches';
import CoreReportModel from 'arches/arches/app/media/js/models/report';

const relatedResourceCollator = new Intl.Collator(arches.activeLanguage || undefined, {
    sensitivity: 'base',
    numeric: true
});

export default CoreReportModel.extend({
    getSortedRelatedResources: function(resourceData) {
        // Keep the loaded data intact for pagination and other report components.
        return resourceData.loadedRelatedResources().slice().sort(function(left, right) {
            return relatedResourceCollator.compare(
                ko.unwrap(left.displayName) || '',
                ko.unwrap(right.displayName) || ''
            );
        });
    }
});
