import ko from 'knockout';
import MapReportViewModel from 'viewmodels/map-report';
import contextMapReportTemplate from 'templates/views/report-templates/context-map-report.htm';

export default ko.components.register('context-map-report', {
    viewModel: function(params) {
        MapReportViewModel.apply(this, [params]);
        this.hideEmptyNodes(true);
    },
    template: contextMapReportTemplate
});
